import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAddressSchedule, closeDtekResources } from "./dtekApi.js";
import {
  renderStatusCard,
  computeOutageIntervals,
  formatIntervals,
  getKyivNow,
  formatDateDisplay,
  addDaysToIsoDate,
  buildDateIndex,
} from "./renderer.js";
import { buildCaption } from "./caption.js";
import { sendTelegramNotification, checkTelegramChat } from "./telegram.js";

function parseTargets() {
  const raw = process.env.TARGETS;
  if (!raw) throw new Error("Не задано змінну TARGETS (список адрес у форматі JSON).");

  let targets;
  try {
    targets = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Не вдалося розібрати TARGETS як JSON: ${error.message}`);
  }

  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error("TARGETS має бути непорожнім масивом адрес.");
  }

  return targets.map((target, index) => {
    const required = ["name", "city", "street", "house"];
    for (const field of required) {
      if (!target[field] || String(target[field]).trim() === "") {
        throw new Error(`У TARGETS[${index}] не заповнено поле «${field}».`);
      }
    }
    return {
      ...target,
      id: target.id || `address_${index + 1}`,
      thread_id: target.thread_id != null ? target.thread_id : null,
    };
  });
}

// Графік однієї доби лише для нашої черги, у вигляді тексту. null — даних ще немає.
function describeDay(dayData, groups) {
  if (!dayData) return null;
  const parts = [];
  groups.forEach((group, index) => {
    const hours = dayData[group];
    if (!hours) return;
    const { off, maybe } = computeOutageIntervals(hours);
    let text = off.length ? formatIntervals(off) : "без відключень";
    if (maybe.length) text += `, можливо ${formatIntervals(maybe)}`;
    parts.push(groups.length > 1 ? `лінія ${index + 1}: ${text}` : text);
  });
  return parts.length ? parts.join("; ") : null;
}

function buildSnapshot(scheduleData) {
  const { fact, preset, groups } = scheduleData;
  const today = getKyivNow().date;
  const tomorrow = addDaysToIsoDate(today, 1);
  const dateIndex = fact ? buildDateIndex(fact) : new Map();
  const dayText = (iso) => describeDay(fact?.data?.[dateIndex.get(iso)], groups);
  return {
    today,
    tomorrow,
    queue: groups.map((group) => preset?.sch_names?.[group] || group).join(", "),
    days: { [today]: dayText(today), [tomorrow]: dayText(tomorrow) },
  };
}

// Планове відключення за графіком — не новина, а аварійне чи екстрене — так.
function unplannedOutage(outage) {
  if (!outage?.reason) return null;
  return /стабіліз|згідно граф/i.test(outage.reason) ? null : outage;
}

function createScheduleHash(scheduleData, snapshot) {
  const payload = {
    queue: snapshot.queue,
    days: snapshot.days,
    alertMessage: scheduleData.alertMessage,
    outage: unplannedOutage(scheduleData.currentOutage),
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function historyPath(targetId) {
  const safeId = String(targetId).replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.resolve("state", `history-${safeId}.json`);
}

function loadHistory(targetId) {
  try {
    return JSON.parse(fs.readFileSync(historyPath(targetId), "utf8"));
  } catch {
    return null;
  }
}

function saveHistory(targetId, history) {
  const file = historyPath(targetId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(history, null, 2), "utf8");
}

function escapeHtml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function findChanges(previous, snapshot) {
  if (!previous?.days) return [];
  const lines = [];
  if (previous.queue !== snapshot.queue) {
    lines.push("🔄 <b>Змінилася черга</b>", `було: ${escapeHtml(previous.queue)}`, `стало: <b>${escapeHtml(snapshot.queue)}</b>`);
  }
  for (const [iso, label] of [[snapshot.today, "сьогодні"], [snapshot.tomorrow, "завтра"]]) {
    const before = previous.days[iso] ?? null;
    const after = snapshot.days[iso];
    if (before === after) continue;
    if (before === null) {
      lines.push(`🆕 <b>З’явився графік на ${label}, ${formatDateDisplay(iso)}</b>`);
    } else {
      lines.push(
        `🔄 <b>Зміни на ${label}, ${formatDateDisplay(iso)}</b>`,
        `було: ${before}`,
        `стало: <b>${after ?? "графік зник із сайту"}</b>`
      );
    }
  }
  return lines;
}

async function runCheck() {
  console.log(`\n🚀 [${new Date().toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" })}] Запуск перевірки графіків ДТЕК КРЕМ`);

  const cleanEnv = (val) => val ? String(val).trim().replace(/^['"]|['"]$/g, '') : undefined;
  const token = cleanEnv(process.env.TELEGRAM_BOT_TOKEN);
  const chatId = cleanEnv(process.env.TELEGRAM_CHAT_ID);
  const targets = parseTargets();

  console.log(`📍 Адрес у списку: ${targets.length}`);

  const failures = [];
  let telegramReady = Boolean(token && chatId);
  if (telegramReady) {
    try {
      const chat = await checkTelegramChat({ token, chatId });
      console.log("💬 Telegram OK");
    } catch (error) {
      telegramReady = false;
      console.error(`❌ Telegram недоступний: ${error.message}`);
      console.error("ℹ️ Картки буде згенеровано локально, але надсилання пропущено.");
      failures.push({ target: "Telegram", error: error.message });
    }
  } else {
    console.warn("⚠️ TELEGRAM_BOT_TOKEN або TELEGRAM_CHAT_ID не задані — картки буде лише збережено локально.");
  }

  try {
    for (const target of targets) {
      console.log("\n────────────────────────────────────────");
      console.log(`🔍 Адреса: ${target.id}`);

      try {
        const scheduleData = await getAddressSchedule(target);
        const snapshot = buildSnapshot(scheduleData);
        const scheduleHash = createScheduleHash(scheduleData, snapshot);
        const previous = loadHistory(target.id);
        const found = findChanges(previous, snapshot);
        // Позначка «було / стало» лишається на картці до кінця дня або до наступної зміни.
        const changes = found.length
          ? { date: snapshot.today, lines: found }
          : previous?.changes?.date === snapshot.today
            ? previous.changes
            : null;
        const photoPath = await renderStatusCard(target, scheduleData, {
          alertMessage: scheduleData.alertMessage,
          currentOutage: scheduleData.currentOutage,
        });

        if (telegramReady) {
          let caption = buildCaption(target, scheduleData);
          if (changes) {
            const withChanges = `${changes.lines.join("\n")}\n\n${caption}`;
            if (withChanges.length <= 1024) caption = withChanges;
          }
          await sendTelegramNotification({
            token,
            chatId,
            threadId: target.thread_id,
            targetId: target.id,
            photoPath,
            caption,
            scheduleHash,
          });
          // Запам'ятовуємо графік лише після успішного надсилання.
          saveHistory(target.id, { queue: snapshot.queue, days: snapshot.days, changes });
        } else {
          console.log(`ℹ️ [${target.name}] Telegram вимкнено — картку збережено: ${photoPath}`);
        }
      } catch (error) {
        failures.push({ target: target.name, error: error.message });
        console.error(`❌ Помилка для «${target.name}»: ${error.message}`);
      }
    }
  } finally {
    await closeDtekResources();
  }

  console.log("\n════════════════════════════════════════");
  if (failures.length) {
    console.error(`⚠️ Завершено з помилками: ${failures.length}`);
    for (const failure of failures) {
      console.error(`   • ${failure.target}: ${failure.error}`);
    }
    return false;
  } else {
    console.log(`🏁 Готово. Успішно оброблено адрес: ${targets.length}`);
    return true;
  }
}

async function main() {
  const isLoopMode = process.argv.includes("--loop") || process.env.LOOP === "true";
  const intervalMinutes = Number(process.env.CHECK_INTERVAL_MINUTES || 30);

  if (!isLoopMode) {
    const success = await runCheck();
    if (!success) process.exitCode = 1;
    return;
  }

  console.log(`🔄 Бот запущений у безперервному режимі (петля). Інтервал: ${intervalMinutes} хв.`);
  
  while (true) {
    try {
      await runCheck();
    } catch (error) {
      console.error(`💥 Критична помилка циклу: ${error.message}`);
    }

    console.log(`⏳ Наступна перевірка через ${intervalMinutes} хв... (${new Date(Date.now() + intervalMinutes * 60000).toLocaleTimeString("uk-UA", { timeZone: "Europe/Kyiv" })})`);
    await new Promise((resolve) => setTimeout(resolve, intervalMinutes * 60000));
  }
}

main().catch((error) => {
  console.error(`💥 Критична помилка: ${error.message}`);
  process.exitCode = 1;
});
