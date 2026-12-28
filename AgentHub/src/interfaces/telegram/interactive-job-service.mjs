import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";

export class InteractiveJobService {
  constructor({ queue, stopping, sendMessage, getInterfaceLanguage = () => "ru", logger = console }) {
    this.queue = queue;
    this.stopping = stopping;
    this.sendMessage = sendMessage;
    this.getInterfaceLanguage = getInterfaceLanguage;
    this.logger = logger;
  }

  schedule(label, targetChatId, operation) {
    const text = (key, params) => interfaceLocalization.forLocale(this.getInterfaceLanguage()).text(key, params);
    try {
      const job = this.queue.enqueue(async () => {
        if (!this.stopping()) await operation();
      });
      void job.catch(async (error) => {
        this.logger.error(`Interactive Telegram job ${label} failed:`, error.message);
        if (!this.stopping() && Number.isSafeInteger(targetChatId)) {
          await this.sendMessage(targetChatId, text("telegram.job.failed", { label, detail: error.message })).catch(() => {});
        }
      });
      return true;
    } catch (error) {
      this.logger.warn(`Interactive Telegram queue rejected ${label}:`, error.message);
      if (Number.isSafeInteger(targetChatId)) {
        void this.sendMessage(
          targetChatId,
          text("telegram.job.queueFull", { label }),
        ).catch(() => {});
      }
      return false;
    }
  }
}
