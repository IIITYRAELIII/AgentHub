import { TaskLifecycleBeginRejectedError } from "./task-board-task.mjs";

function reject(message) {
  throw new TaskLifecycleBeginRejectedError(message);
}

function clean(value) {
  if (typeof value !== "string") reject("Ожидается текст");
  return value.replace(/\r\n?/gu, "\n").trim();
}

function normalizeQuestions(input, previous = []) {
  if (!Array.isArray(input)) reject("Ожидается список вопросов");
  const seen = new Set();
  return input.map(item => {
    const question = clean(item?.question);
    if (!question || seen.has(question)) reject("Укажи уникальный текст каждого вопроса");
    seen.add(question);
    if (!Array.isArray(item.options)) reject("Укажи варианты ответа");
    const options = item.options.map(clean);
    if (!options.length || options.includes("") || new Set(options).size !== options.length) {
      reject("Укажи непустые, разные варианты ответа");
    }
    const match = previous.find(q => q.question === question && JSON.stringify(q.options) === JSON.stringify(options));
    return { question, options, answer: match?.answer ?? null };
  });
}

export function stageOf({ requirements, specification }) {
  if (!requirements.approvedAt) return "requirements";
  return specification.approvedAt ? "implementation" : "specification";
}

export function initialAgreement(text, questions = []) {
  return {
    requirements: { text: clean(text), version: 1, questions: normalizeQuestions(questions), approvedAt: null },
    specification: { text: "", version: 0, questions: [], approvedAt: null },
    stage: "requirements",
  };
}

export function assertTaskStage(task, implementation = false) {
  if (task.agreement?.stage === "requirements") reject("Сначала согласуй требования в карточке задачи");
  if (implementation && task.agreement?.stage === "specification") {
    reject("Доступен только анализ. Сначала согласуй постановку в карточке задачи");
  }
}

export function assertWorkflowAgreement(task, status) {
  if (["testing", "awaiting_implementation", "done"].includes(status)) assertTaskStage(task, true);
}

// Only the interactive card supplies decisions. Drafts never accept an approval or an answer.
export function changeAgreement(task, change, now) {
  const { section, action, expectedRevision } = change;
  if (task.revision !== expectedRevision) reject("Карточка изменилась. Открой актуальную версию");
  if (!["requirements", "specification"].includes(section)) reject("Неизвестный раздел согласования");
  const agreement = structuredClone(task.agreement ?? initialAgreement(""));
  const doc = agreement[section];
  if (section === "specification" && !agreement.requirements.approvedAt) {
    reject("Сначала согласуй требования");
  }
  if (action === "draft") {
    const text = clean(change.text);
    const questions = normalizeQuestions(change.questions ?? doc.questions, doc.questions);
    if (text === doc.text && JSON.stringify(questions) === JSON.stringify(doc.questions)) {
      reject("Текст и вопросы не изменились");
    }
    const previous = doc.approvedAt
      ? { text: doc.text, questions: doc.questions, version: doc.version, approvedAt: doc.approvedAt }
      : doc.previous;
    if (previous) {
      const reason = clean(change.reason ?? (doc.approvedAt ? "" : doc.reason ?? ""));
      if (!reason) reject("Укажи причину отступления от согласованной версии");
      doc.previous = previous;
      doc.reason = reason;
    }
    doc.version = task.agreement ? doc.version + 1 : 1;
    doc.text = text;
    doc.questions = questions;
    doc.approvedAt = null;
    if (section === "requirements") {
      const spec = agreement.specification;
      if (spec.approvedAt) {
        spec.previous = { text: spec.text, questions: spec.questions, version: spec.version, approvedAt: spec.approvedAt };
        spec.reason = "Изменились требования";
        spec.approvedAt = null;
      }
    }
  } else {
    if (!doc.text || doc.approvedAt || change.version !== doc.version) reject("Версия недоступна для согласования");
    if (action === "answer") {
      const question = doc.questions[change.index];
      const answer = clean(change.answer);
      if (!Number.isInteger(change.index) || !question || !answer) reject("Выбери ответ или укажи свой");
      question.answer = answer;
    } else if (action === "approve") {
      if (doc.questions.some(q => !q.answer)) reject("Сначала ответь на все вопросы");
      doc.approvedAt = new Date(now).toISOString();
    } else reject("Неизвестное действие согласования");
  }
  agreement.stage = stageOf(agreement);
  return agreement;
}
