/**
 * Global type declarations for BonusVarsler
 */

// CSS module declarations
declare module "*.css" {
  const content: string;
  export default content;
}

// Chrome/Browser extension types
declare namespace chrome {
  namespace storage {
    interface StorageArea {
      get(keys: string | string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: StorageArea;
  }

  namespace runtime {
    interface PortEvent<T extends (...args: never[]) => void> {
      addListener(callback: T): void;
      removeListener(callback: T): void;
    }
    interface Port {
      name: string;
      postMessage(message: unknown): void;
      disconnect(): void;
      onMessage: PortEvent<(message: unknown) => void>;
      onDisconnect: PortEvent<() => void>;
    }
    const lastError: { message?: string } | undefined;
    function getURL(path: string): string;
    function sendMessage(message: unknown): Promise<unknown>;
    function connect(connectInfo?: { name?: string }): Port;
  }
}

// Global browser object (Firefox/Edge)
declare const browser: typeof chrome | undefined;
