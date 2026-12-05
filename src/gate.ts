/*
 * The METACOM folder's gate, for `@lautstark/sicherung/svelte/FolderAccess`:
 * the notice a product puts on its main screen when the browser has let go of
 * a folder, with one button that asks for every such folder at once.
 *
 * The shape is sicherung's `Gate`, written out here rather than imported:
 * conventions.md §6.0 keeps the provider packages from depending on each other,
 * and the notice only needs these four members. The words for the pictures'
 * folder are the notice's, so nothing here is a sentence.
 */

import type { MetacomProvider } from './metacom.js';

export interface MetacomGate {
  readonly holds: 'pictures';
  waiting(): { folder: string; why: 'permission' | 'unreachable' } | null;
  ask(): Promise<boolean>;
  subscribe(listener: () => void): () => void;
}

type Asked = Pick<MetacomProvider, 'status' | 'requestPermission' | 'subscribe' | 'storedName' | 'checkAccess'>;

/**
 * Waits where `needsAttention` says somebody has to act and a press can help:
 * `permission-needed`, and a folder that would not read — a withdrawn
 * permission often shows up as exactly that. Not `no-images`: asking again
 * finds the same empty folder, and the settings panel is where another one is
 * chosen.
 *
 * `ask` is `requestPermission()`, which starts the browser's request at once
 * when the handle was kept from `restore()`, and walks or adopts the index
 * once it is granted. The provider tells its subscribers, so pictures come
 * back by themselves wherever a product already listens.
 */
export function metacomGate(metacom: Asked): MetacomGate {
  return {
    holds: 'pictures',
    waiting() {
      const status = metacom.status();
      const folder = metacom.storedName;
      if (status.kind === 'needs-setup' && status.code === 'permission-needed') {
        return { folder, why: 'permission' };
      }
      if (status.kind === 'error' && status.code === 'read-failed') return { folder, why: 'unreachable' };
      return null;
    },
    ask: () => metacom.requestPermission(),
    /*
     * Subscribing also looks again whenever the page comes back into view.
     * Chrome withdraws a permission while a tab sits in the background and
     * says nothing, so the moment somebody returns to the page is the moment
     * the notice has to be right - not the first picture that fails to load,
     * which on a page already drawn may be never.
     */
    subscribe(listener) {
      const off = metacom.subscribe(listener);
      if (typeof document === 'undefined') return off;
      const look = () => {
        if (document.visibilityState === 'visible') void metacom.checkAccess();
      };
      document.addEventListener('visibilitychange', look);
      globalThis.addEventListener?.('focus', look);
      return () => {
        off();
        document.removeEventListener('visibilitychange', look);
        globalThis.removeEventListener?.('focus', look);
      };
    },
  };
}
