/**
 * Extension i18n adapter
 * Loads messages from _locales/
 */

import type { I18nAdapter, Messages } from "./types.js";

// Use browser API (Firefox) or chrome API (Chrome/Edge)
function getBrowserAPI(): typeof chrome {
  return typeof browser !== "undefined" ? browser : chrome;
}

export class ExtensionI18n implements I18nAdapter {
  private messages: Messages = {};
  private loadedLang: string | null = null;

  async loadMessages(lang: string): Promise<void> {
    if (this.loadedLang === lang) {
      return;
    }
    try {
      const url = getBrowserAPI().runtime.getURL(`_locales/${lang}/messages.json`);
      const response = await fetch(url);
      if (!response.ok) {
        this.messages = {};
        this.loadedLang = null;
        return;
      }
      this.messages = (await response.json()) as Messages;
      this.loadedLang = lang;
    } catch {
      this.messages = {};
      this.loadedLang = null;
    }
  }

  getMessage(key: string, substitutions?: string | string[]): string {
    const entry = this.messages[key];
    if (!entry || !entry.message) {
      return key;
    }

    let msg = entry.message;

    // Handle substitutions
    if (substitutions !== undefined) {
      const subs = Array.isArray(substitutions) ? substitutions : [substitutions];
      subs.forEach((sub, index) => {
        const placeholder = `$${index + 1}`;
        msg = msg.replace(placeholder, () => sub);
        // Also handle named placeholders without compiling per-call RegExp
        if (entry.placeholders) {
          for (const [name, config] of Object.entries(entry.placeholders)) {
            if (config.content === placeholder) {
              msg = msg.replaceAll(`$${name.toUpperCase()}$`, () => sub);
            }
          }
        }
      });
    }

    return msg;
  }
}

// Singleton instance
let instance: ExtensionI18n | null = null;

export function getExtensionI18n(): ExtensionI18n {
  if (!instance) {
    instance = new ExtensionI18n();
  }
  return instance;
}
