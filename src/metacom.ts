import type JSZipType from 'jszip';
import { metacomStore, type MetacomEntry } from './storage.js';
import { foldGerman, scoreLabel } from './text.js';
import type { Candidate, ProviderListener, ProviderStatus, SymbolProvider } from './types.js';

const IMAGE_EXT = /\.(png|jpe?g|svg|webp|gif|bmp)$/i;

/** Object URLs are cheap to recreate; cap the live set so long sessions do not leak. */
const MAX_LIVE_URLS = 400;

/**
 * The German negation words, folded, as a closed set.
 *
 * METACOM's negation symbol is filed as `nichtkein`, and the printed symbol
 * reads "nicht/kein" - a slash-pair, run together because a slash cannot go in
 * a filename. A slash-pair is not a compound: it joins two words that mean the
 * same thing in that position, where a compound names a third thing built out
 * of the first two. That difference is the whole of what `pairApart` below is
 * allowed to act on, and nothing in the string says which one you are looking
 * at - only the words do.
 *
 * This is the negation group and only the negation group. German's lexicon
 * groups them - `german/data/lemmas-other.ts` maps every "kein" form and
 * "nein" onto "nicht" - and that table is the general statement of the rule,
 * but it is 104 KB and this entry point deliberately carries none of it (the
 * German pipeline is its own module for exactly that reason). So the one group
 * METACOM actually ships as a pair is written out here instead, and another
 * kind of pair would need the lexicon rather than another line in this list.
 */
const NEGATIONS = new Set([
  'nicht', 'kein', 'keine', 'keinem', 'keinen', 'keiner', 'keines', 'nein',
]);

type Source =
  | { kind: 'none' }
  | { kind: 'handle'; handle: FileSystemDirectoryHandle }
  | { kind: 'files'; files: Map<string, File> }
  | { kind: 'zip'; zip: JSZipType }
  /* A METACOM ZIP lying in the folder somebody chose. The folder's handle is
     what is stored, so the archive is opened again on the first picture after
     a reload rather than lost with the session, as a ZIP handed over on its
     own is. */
  | { kind: 'packed'; handle: FileSystemDirectoryHandle; name: string; zip: Promise<JSZipType> | null };

/**
 * METACOM is commercial and licensed per person. The hard rule this class exists
 * to enforce:
 *
 *   No METACOM image byte is ever uploaded, transmitted, or written to any server.
 *
 * Concretely: images are read from the user's own disk on demand and handed to
 * <img> as short-lived object URLs. Image bytes are NEVER written to storage —
 * only the filename index is cached, so a cold start does not have to re-walk
 * ~10k files. Nothing derived from these files leaves the browser.
 *
 * Two things hold that up beyond good intentions. This class never calls `fetch`
 * or any other network API — there is no code path from a licensed file to the
 * wire. And `storage.ts` gives it nowhere to put bytes even if one were added.
 */
export class MetacomProvider implements SymbolProvider {
  readonly id = 'metacom' as const;
  readonly name = 'METACOM';
  /** The user's own licensed copy; no attribution obligation on our side. */
  readonly attribution = null;

  #source: Source = { kind: 'none' };
  #entries: MetacomEntry[] = [];
  #byPath = new Map<string, MetacomEntry>();
  /* Built on the first search after an index changes, thrown away with it. */
  #categories: Map<string, readonly string[]> | null = null;
  /*
   * Every entry's label, folded, in the index's own order — and `pairApart`'s
   * answer for it, which is null for all but a handful.
   *
   * Both used to be worked out inside the loop in search(), which is to say
   * once per entry per keystroke. Folding is not a cheap string operation:
   * `normalize`, `toLowerCase`, four `replace`s and a Unicode property regex,
   * run over all of a household's 68,000 labels before the first of them was
   * scored. Measured on a synthetic index of that shape, it was most of what a
   * search cost, and a keystroke is the one place in this package where a
   * person is waiting on the main thread.
   *
   * The answer to a query cannot be cached, because every query is a different
   * question. Its input can: these change only when the index does, so they
   * are derived once per index and dropped with it, the way #categories is.
   */
  #folded: { label: string; paired: string | null }[] | null = null;
  /*
   * The entries behind each file name, keyed by the NFC-composed stem with its
   * case intact — what `idForName` resolves against. See #stems().
   */
  #byStem: Map<string, MetacomEntry[]> | null = null;
  /* The stems again, keyed lower-case, for idForNameIgnoringCase(). Built on
     its first use, dropped with #byStem. */
  #byFoldedStem: Map<string, string[]> | null = null;
  /* The folders that tell parallel renderings apart — see renderings(). */
  #renderingList: { segment: string; count: number }[] | null = null;
  #objectUrls = new Map<string, string>();
  /*
   * Reads that have started and not yet finished, by id, so that a picture
   * asked for twice before the first answer arrives is read once and gets one
   * URL. Without it both callers read the file, both made an object URL, and
   * the map kept the second - the first stayed live, holding its blob, with
   * nothing left that would ever revoke it. A picker mounting a grid in which
   * the same symbol appears twice did exactly that on every search.
   */
  #pending = new Map<string, Promise<string | null>>();
  /*
   * Which folder a read belongs to. Bumped by #revokeAll, which is to say
   * every time the pictures this provider holds stop being the ones it may
   * hand out - a folder forgotten, a folder replaced.
   *
   * A read is an await, and #revokeAll is not: forget() clears the map at
   * once, and a read already under way used to come back afterwards and
   * write its URL into the map it had just been cleared out of. That is a
   * live blob: URL of a licensed picture, still answering for its path after
   * the person said to stop reading the folder - and after a replacement,
   * the previous folder's artwork answering for the new folder's path. A
   * read that finds the generation moved returns null, as a picture that is
   * not there does, and never makes a URL at all.
   */
  #generation = 0;
  /*
   * The folders already opened, by their path under the collection root.
   *
   * Opening one is not free: it is a question put to the file system, and in a
   * METACOM collection — 68,000 files in one household's — it measured around
   * 30ms. #readBlob walked the path from the root for every single picture, so
   * a picker showing two dozen suggestions opened the same four folders two
   * dozen times: 76 openings and 2.3 seconds for one press, measured in that
   * household's browser. The handles are good for as long as the source is.
   *
   * Promises rather than handles, because the misses arrive together — two
   * dozen pictures resolve in parallel and would otherwise all miss, all open,
   * and all cache the same folder. A failed opening is forgotten again, so a
   * folder that was not there when it was first asked for can still be found
   * later.
   */
  #dirs = new Map<string, Promise<FileSystemDirectoryHandle>>();
  #rootName = '';
  #preferred: string | null = null;
  #status: ProviderStatus =
    { kind: 'needs-setup', code: 'no-folder' };
  #listeners = new Set<ProviderListener>();

  subscribe(listener: ProviderListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(): void {
    for (const l of this.#listeners) l();
  }

  #setStatus(status: ProviderStatus): void {
    this.#status = status;
    this.#emit();
  }

  status(): ProviderStatus {
    return this.#status;
  }

  isReady(): boolean {
    return this.#status.kind === 'ready' && this.#entries.length > 0;
  }

  get rootName(): string {
    return this.#rootName;
  }

  /**
   * How many image files were indexed. A count, not the index: the list of
   * filenames is derived from the user's licensed folder and stays inside this
   * package. Callers reach individual entries only through `search`, scoped to a
   * term the user typed.
   */
  get symbolCount(): number {
    return this.#entries.length;
  }

  /**
   * How many pictures the walk under way has found so far, for a panel that
   * wants to say something moves while ten thousand files are read. Told
   * through `subscribe` every few hundred; zero when nothing is being walked.
   */
  get found(): number {
    return this.#found;
  }
  #found = 0;

  /** True when the browser can persist the folder choice across visits. */
  static get supportsPersistentPicker(): boolean {
    return typeof (globalThis as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
  }

  /* ------------------------------------------------------------ restore --- */

  /**
   * Re-attaches to a previously chosen folder on startup. Chromium keeps the
   * handle valid across visits but may still require a permission click, so a
   * failure here is normal and simply falls back to "needs setup".
   */
  async restore(): Promise<boolean> {
    const stored = await metacomStore.readHandle();
    if (!stored) return false;

    const handle = stored as FileSystemDirectoryHandle;
    if (!(await this.#ensureReadPermission(handle))) return false;

    this.#source = { kind: 'handle', handle };
    const index = await metacomStore.readIndex();
    if (index && index.entries.length > 0) {
      if (index.zip) this.#source = { kind: 'packed', handle, name: index.zip, zip: null };
      this.#adopt(index.entries, index.rootName);
      return true;
    }
    await this.#buildIndexFromHandle(handle);
    return this.isReady();
  }

  /**
   * The stored folder while it waits for a press, kept from the moment
   * permission was found missing.
   *
   * So that the press can ask at once. `requestPermission` needs the click to
   * still be fresh, and the notice on a product's main screen asks for the
   * data folder and this one inside the same click: reading the handle back
   * out of IndexedDB first put a wait in front of the request, while the
   * other folder's dialog may already be open. Cleared the moment the walk
   * starts or the folder is let go.
   */
  #waiting: FileSystemDirectoryHandle | null = null;

  /** The stored folder's name, also while it waits for permission — when
   *  `rootName` is still empty because nothing has been read from it yet. */
  get storedName(): string {
    return this.#rootName || this.#waiting?.name || '';
  }

  /** Called when a restored handle needs the user to re-confirm permission. */
  async requestPermission(): Promise<boolean> {
    const stored = this.#waiting ?? await metacomStore.readHandle();
    if (!stored) return false;
    const handle = stored as FileSystemDirectoryHandle & {
      requestPermission?: (d: { mode: string }) => Promise<PermissionState>;
    };
    try {
      const state = (await handle.requestPermission?.({ mode: 'read' })) ?? 'granted';
      if (state !== 'granted') return false;
    } catch {
      return false;
    }
    this.#source = { kind: 'handle', handle };
    return this.restore();
  }

  /**
   * Asks the browser whether this page may still read the folder, and where
   * it may not, says so: `permission-needed`, as after a reload.
   *
   * Chrome can withdraw the permission while a page is open — after the tab
   * sat in the background, or once the site's other tabs closed — and nothing
   * tells the page. The status only ever moved in `restore()` and the methods
   * that choose a folder, so it went on saying `ready` over a folder every
   * read was refused from: on 2026-12-05 the pictures were gone, the notice on
   * the main screen stayed hidden, and the panel offered no „Zugriff
   * bestätigen“ either, only choosing the folder again.
   *
   * Called by a read that failed, and by `metacomGate` whenever the page comes
   * back into view. Answers whether access is still there; a folder that does
   * not ask permission at all (a ZIP, a file list) always has it.
   */
  checkAccess(): Promise<boolean> {
    const source = this.#source;
    if (source.kind !== 'handle' && source.kind !== 'packed') return Promise.resolve(true);
    this.#checking ??= this.#stillAllowed(source).finally(() => { this.#checking = null; });
    return this.#checking;
  }

  /* One question at a time: a page whose thirty pictures all failed at once
     asks the browser once. */
  #checking: Promise<boolean> | null = null;

  async #stillAllowed(source: Source & { handle: FileSystemDirectoryHandle }): Promise<boolean> {
    const scoped = source.handle as FileSystemDirectoryHandle & {
      queryPermission?: (d: { mode: string }) => Promise<PermissionState>;
    };
    let state: PermissionState;
    try {
      state = (await scoped.queryPermission?.({ mode: 'read' })) ?? 'granted';
    } catch {
      // No answer is not a refusal; the next failed read asks again.
      return true;
    }
    if (state === 'granted') return true;
    // Let go of, or replaced, while the browser was answering.
    if (this.#source !== source) return true;
    this.#waiting = source.handle;
    /* Said once. Pictures ask again whenever the provider tells its
       subscribers, every ask fails while the permission is away, and each
       failure lands here: telling them again would go round for ever. */
    if (this.#status.kind === 'needs-setup' && this.#status.code === 'permission-needed') return false;
    this.#setStatus({ kind: 'needs-setup', code: 'permission-needed' });
    return false;
  }

  /* -------------------------------------------------------------- pick ---- */

  /** Chromium path: one-time pick, remembered across visits. */
  async pickDirectory(): Promise<void> {
    const picker = (globalThis as {
      showDirectoryPicker?: (o?: { mode?: string }) => Promise<FileSystemDirectoryHandle>;
    }).showDirectoryPicker;
    if (!picker) throw new Error('Dieser Browser unterstützt die Ordnerauswahl nicht.');

    await this.useDirectoryHandle(await picker({ mode: 'read' }));
  }

  /**
   * Adopts a directory handle the host already holds — a handle carried over from
   * an older storage location, or one obtained by the host's own picker. The
   * capability granted is identical to `pickDirectory`: permission to read the
   * user's folder, in this browser, for as long as the browser honours it.
   */
  async useDirectoryHandle(handle: FileSystemDirectoryHandle): Promise<void> {
    await this.#reading(async () => {
      /*
       * A different folder takes the previous one's index with it — here, and
       * not only when the new one has been walked.
       *
       * The walk is the usual way the old index goes (#adopt replaces it), and
       * it is skipped when the new handle still needs a click. Everything of
       * the old folder then stayed: its entries went on answering search(),
       * its open folders went on serving pictures by path, the panel named
       * the old root above „Zugriff bestätigen" - and the stored index, still
       * the old folder's, was what restore() adopted once the click came,
       * filed under the new handle. Ids from one licensed folder resolved
       * against another.
       *
       * The same folder handed over again keeps both: dropping its stored
       * index would cost a re-walk of ten thousand files for nothing.
       */
      const current = this.#source.kind === 'handle' || this.#source.kind === 'packed'
        ? this.#source.handle : null;
      const stored = await metacomStore.readHandle().catch(() => null);
      if (!(await sameFolder(current, handle))) this.#letGo(handle.name);
      const keepIndex = await sameFolder(stored, handle);

      this.#source = { kind: 'handle', handle };
      // Only the handle is stored — a capability to read, not any file content.
      await metacomStore.writeHandle(handle);
      // A handle straight from the picker is granted; one carried over from
      // elsewhere may need the user to confirm again, which needs a click.
      if (!(await this.#ensureReadPermission(handle))) {
        // Empty rather than deleted: restore() reads an empty index as „walk
        // the folder", which is the answer for a folder never walked.
        if (!keepIndex) await metacomStore.writeIndex(handle.name, []);
        return;
      }
      await this.#buildIndexFromHandle(handle);
    });
  }

  /**
   * Chromium keeps a handle valid across visits but may still want the user to
   * re-confirm, and that confirmation needs a gesture we do not have here. So a
   * refusal is not an error: it asks for a click and waits.
   */
  async #ensureReadPermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
    const scoped = handle as FileSystemDirectoryHandle & {
      queryPermission?: (d: { mode: string }) => Promise<PermissionState>;
    };
    try {
      if (((await scoped.queryPermission?.({ mode: 'read' })) ?? 'granted') === 'granted') {
        this.#waiting = null;
        return true;
      }
    } catch {
      return false;
    }
    this.#waiting = handle;
    this.#setStatus({
      kind: 'needs-setup',
      code: 'permission-needed',
    });
    return false;
  }

  /** Firefox/Safari path: <input type="file" webkitdirectory>. Session-only. */
  async useFileList(fileList: FileList | File[]): Promise<void> {
    /* The same rule as a chosen folder's (see #buildIndexFromHandle): a
       METACOM ZIP at the top of the picked folder is read and the rest is not. */
    const packed = zipAmong(Array.from(fileList));
    if (packed) return this.useZip(packed);
    this.#setStatus({ kind: 'loading', code: 'reading-folder' });
    await this.#reading(async () => {
      const files = new Map<string, File>();
      const entries: MetacomEntry[] = [];

      for (const file of Array.from(fileList)) {
        const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        if (!IMAGE_EXT.test(rel)) continue;
        files.set(rel, file);
        entries.push(makeEntry(rel));
      }

      const root = entries.length > 0 ? firstSegment(entries[0].path) : 'METACOM';
      this.#source = { kind: 'files', files };
      await metacomStore.writeIndex(root, entries);
      this.#adopt(entries, root);
    });
  }

  /** Last-resort path: a zip of the user's own symbol folder, unpacked in-browser. */
  async useZip(file: File): Promise<void> {
    this.#setStatus({ kind: 'loading', code: 'unpacking-zip' });
    await this.#reading(async () => {
      // Loaded on demand: JSZip is large and only this fallback path needs it.
      const { default: JSZip } = await import('jszip');
      const zip = await JSZip.loadAsync(file);
      const entries: MetacomEntry[] = [];

      zip.forEach((path, entry) => {
        if (entry.dir || !IMAGE_EXT.test(path)) return;
        entries.push(makeEntry(path));
      });

      this.#source = { kind: 'zip', zip };
      const root = file.name.replace(/\.zip$/i, '');
      await metacomStore.writeIndex(root, entries);
      this.#adopt(entries, root);
    });
  }

  /**
   * One way of taking in a folder, which either ends in a status or says why
   * it did not.
   *
   * Each of the three ways in sets `loading` and then awaits things that can
   * fail: a file that is not a ZIP at all, a ZIP JSZip cannot read, a browser
   * whose IndexedDB refuses the index. The rejection reached the caller, and
   * the status stayed `loading` - for good. A panel drew „Die ZIP-Datei wird
   * entpackt …" for the rest of the session, under a row of buttons that had
   * come back to life, and `needsAttention` said nothing was wrong.
   *
   * So a failure becomes `read-failed`, with what the platform said as its
   * `detail` - the shape #buildIndexFromHandle has always used for a walk
   * that fails - and is still thrown. The promise rejecting is what callers
   * of 2.x already handle, and turning it into a quiet success would be a
   * change in what these methods mean; the status is what was missing.
   */
  async #reading(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      this.#setStatus({
        kind: 'error',
        code: 'read-failed',
        ...(err instanceof Error ? { detail: err.message } : {}),
      });
      throw err;
    }
  }

  /** Forgets the folder, the index and every live URL. */
  async forget(): Promise<void> {
    this.#letGo('');
    this.#source = { kind: 'none' };
    await metacomStore.clear();
    this.#setStatus(
      { kind: 'needs-setup', code: 'no-folder' },
    );
  }

  /** Re-walks the folder, for when the user has added symbols since the last index. */
  async rebuildIndex(): Promise<void> {
    const source = this.#source;
    if (source.kind === 'handle' || source.kind === 'packed') await this.#buildIndexFromHandle(source.handle);
  }

  /* ------------------------------------------------------------- index ---- */

  async #buildIndexFromHandle(handle: FileSystemDirectoryHandle): Promise<void> {
    /*
     * „Hast du nur die ZIP-Datei, wähl den Ordner, in dem sie liegt." A browser's
     * folder picker shows no files, so somebody holding only METACOM's download
     * picks the folder it lies in, usually Downloads. That folder is not walked:
     * it can hold anything, and every screenshot in it would be indexed as a
     * METACOM symbol. The archive is read instead, and the folder's handle is
     * what is remembered.
     */
    const packed = await zipInside(handle).catch(() => null);
    if (packed) {
      await this.#reading(async () => {
        this.#setStatus({ kind: 'loading', code: 'unpacking-zip' });
        this.#source = { kind: 'packed', handle, name: packed, zip: null };
        const zip = await this.#unpacked();
        const entries: MetacomEntry[] = [];
        zip.forEach((path, entry) => {
          if (!entry.dir && IMAGE_EXT.test(path)) entries.push(makeEntry(path));
        });
        const root = packed.replace(/\.zip$/i, '');
        await metacomStore.writeIndex(root, entries, packed);
        this.#adopt(entries, root);
      }).catch(() => undefined); // read-failed is the status now, as for a walk that fails
      return;
    }
    this.#source = { kind: 'handle', handle };
    this.#setStatus({ kind: 'loading', code: 'indexing' });
    let entries: MetacomEntry[] = [];
    this.#found = 0;
    try {
      /* Counted here rather than off `entries.length`, which is only filled in
         once the overlapping reads have landed: the count is what the panel
         says while they are still running. */
      let seen = 0;
      entries = await walk(handle, '', () => {
        seen += 1;
        if (seen % 250 === 0) { this.#found = seen; this.#emit(); }
      });
    } catch (err) {
      this.#setStatus({
        kind: 'error',
        code: 'read-failed',
        // Present only when the browser actually said something; `code` is
        // what the product turns into a sentence.
        ...(err instanceof Error ? { detail: err.message } : {}),
      });
      return;
    } finally {
      this.#found = 0;
    }
    // Filenames only. This index stays on this machine, in this browser.
    // Through #reading, because the walk was the only failure handled here and
    // a refused write left `indexing` standing for good.
    await this.#reading(async () => {
      await metacomStore.writeIndex(handle.name, entries);
      this.#adopt(entries, handle.name);
    });
  }

  /** The archive a `packed` source stands for, opened once per session. */
  async #unpacked(): Promise<JSZipType> {
    const source = this.#source;
    if (source.kind !== 'packed') throw new Error('No ZIP in the chosen folder.');
    source.zip ??= (async () => {
      const file = await (await source.handle.getFileHandle(source.name)).getFile();
      const { default: JSZip } = await import('jszip');
      return JSZip.loadAsync(file);
    })();
    try {
      return await source.zip;
    } catch (err) {
      // A failed opening is not remembered, so the next picture tries again.
      source.zip = null;
      throw err;
    }
  }

  /** Everything held about the current folder, dropped in memory. */
  #letGo(rootName: string): void {
    this.#waiting = null;
    this.#revokeAll();
    this.#entries = [];
    this.#byPath.clear();
    this.#categories = null;
    this.#folded = null;
    this.#byStem = null;
    this.#byFoldedStem = null;
    this.#renderingList = null;
    this.#rootName = rootName;
  }

  #adopt(entries: MetacomEntry[], rootName: string): void {
    /*
     * The live object URLs belong to the folder being replaced. They are keyed
     * by path, so any that outlive the swap keep answering with the previous
     * folder's artwork — a file that is no longer there still shows a picture,
     * and picking a different rendering of the same word appears to do nothing.
     * Nothing else drops them: the map is trimmed only when it grows past its
     * limit, which can take an entire session.
     */
    this.#revokeAll();
    this.#entries = entries;
    this.#byPath = new Map(entries.map((e) => [e.path, e]));
    this.#categories = null;
    this.#folded = null;
    this.#byStem = null;
    this.#byFoldedStem = null;
    this.#renderingList = null;
    this.#rootName = rootName;
    this.#setStatus(
      entries.length > 0
        ? { kind: 'ready' }
        : {
            kind: 'error',
            code: 'no-images',
          },
    );
    if (entries.length > 0) this.#warm(entries);
  }

  /**
   * The derived tables, worked out before anybody asks for them.
   *
   * Each of them is built on first use and costs a pass or two over the whole
   * index — folding 40,000 labels is around 110 ms. Built on demand, that is
   * paid by whoever asks first, and who asks first is a person who has just
   * typed a letter or opened something saved. Nothing is waiting here: the
   * folder has been read, the status says `ready`, and the next thing to
   * happen is somebody's first keystroke.
   *
   * After a turn of the event loop rather than now, because `#adopt` is on the
   * path that answers the folder picker and the panel wants to draw „Fertig"
   * without 150 ms of string work in front of it.
   *
   * `entries` is the index this was called about: a folder let go of, or
   * replaced, in that one turn leaves this with nothing to warm, and warming
   * it anyway would rebuild the tables of a folder the provider no longer
   * holds — and so revive the thing #letGo and #revokeAll exist to prevent.
   */
  #warm(entries: MetacomEntry[]): void {
    setTimeout(() => {
      if (this.#entries !== entries) return;
      this.#foldedLabels();
      this.#stems();
      this.#categoriesOf();
    }, 0);
  }

  /* ------------------------------------------------------------ search ---- */

  async search(query: string): Promise<Candidate[]> {
    const term = query.trim();
    if (!term || this.#entries.length === 0) return [];
    const folded = foldGerman(term);

    /*
     * The folded label, and only the folded label.
     *
     * There used to be a second pass here, scoring each of the entry's `terms`
     * - the label's own words, "nicht binär" held as ["nicht", "binaer"] - and
     * keeping whichever came out higher. That pass is what a picker searching
     * "nicht" ran into. scoreLabel answers "how well does this LABEL answer the
     * query", and a single word handed to it as a label can only come back
     * exact: "nicht" IS the whole of what it was given. So every label with
     * "nicht" anywhere among its words scored 100, the answer was two dozen
     * rows all claiming to be the word itself, and the only thing left holding
     * them apart was the length tie-break below - which is there to order
     * parallel renderings, not to carry this.
     *
     * Nothing is lost by dropping it, and that is checkable rather than hoped
     * for: the ladder already asks every question a term could answer, of the
     * same folded string the terms were split from. A term equal to the query
     * is one of the label's words (60). A term starting with it is a word
     * starting with it (40). A term containing it means the label contains it
     * (25). All three clear the threshold, so the same entries match - they
     * are ranked against each other properly now instead of tying at the top.
     */
    /*
     * The other half of the same report, and the half ranking can fix.
     *
     * METACOM writes some pairs apart and some together. `nicht_binaer`
     * reaches the label "nicht binaer", which scoreLabel reads as the query
     * followed by more - 70. `nichtkein` is the negation pair "nicht/kein"
     * written without its slash, and scoreLabel has no separator to find: 55,
     * a bare prefix, below every spelling of "nicht binaer" and below "nichte"
     * and "nichts" on the length tie-break as well. So the one symbol a picker
     * searching "nicht" is after was buried under nine unrelated ones.
     *
     * `pairApart` puts the slash back, as a space, and only where the label
     * really is a pair. It is deliberately narrow. An earlier version of this
     * asked only whether what followed the query looked like a word, which
     * also promoted "nichtbinaer" - and that is a compound, a different word
     * that happens to start the same way. vorlaut reads this score as a grade
     * and captions an answer that holds no picture of the word itself, so
     * flattening that distinction took its caption away for the exact search
     * it was written for. A pair is two words; a compound is one. Only the
     * first is rewritten.
     *
     * Scored, never stored: the label a caller sees is still the one the
     * filename gave. And membership cannot change - a label it rewrites
     * already began with one of the pair, so it already scored at least 55 and
     * was already in the answer. Rows are reordered; none appear, none drop.
     */
    const folders = this.#categoriesOf();
    const prepared = this.#foldedLabels();
    const scored: Candidate[] = [];
    for (let at = 0; at < prepared.length; at += 1) {
      const { label, paired } = prepared[at]!;
      /*
       * The gate, and it is exact rather than a heuristic: every rung of
       * scoreLabel's ladder that clears the threshold below requires the query
       * to appear in the label. Equal to it contains it; starting with it,
       * with or without a separator, contains it; a word of the label that is
       * the query, or starts with it, is part of the label and contains it;
       * and the last rung above 5 *is* containment. So a label that does not
       * contain the query cannot score 25, and asking the cheap question first
       * spares nearly every entry the split-and-compare ladder.
       *
       * `paired` is asked too, because it is the one rewrite that adds a
       * character the label itself has not got: a search for „nicht kein"
       * is contained in „nicht kein" and not in „nichtkein".
       */
      if (!label.includes(folded) && !(paired !== null && paired.includes(folded))) continue;
      let best = scoreLabel(folded, label);
      if (paired) best = Math.max(best, scoreLabel(folded, paired));
      if (best >= 25) {
        const entry = this.#entries[at]!;
        const categories = folders.get(entry.path);
        scored.push({
          id: entry.path,
          label: entry.label,
          score: best,
          ...(categories ? { categories } : {}),
        });
      }
    }

    /*
     * The preference orders equals and nothing more. It sits below the score
     * so a rendering can never outrank a better match — a word that exists in
     * only one folder still wins its own search — and above label length,
     * because parallel renderings share a file name and therefore tie there
     * too. Without it the winner among identical names is whichever the index
     * happened to list first.
     *
     * Label length is what answers "nicht" once the rewrite above has put the
     * pair on the same rung as the separated spellings: "nichtkein" is shorter
     * than "nicht binaer" and than every SW variant of it, and the least
     * embellished label is the word asked for.
     */
    return scored
      .sort((a, b) => b.score - a.score
        || this.#renderingRank(a.id) - this.#renderingRank(b.id)
        || a.label.length - b.label.length)
      .slice(0, 24);
  }

  /** Every label folded, and paired where it is a pair — see #folded. */
  #foldedLabels(): { label: string; paired: string | null }[] {
    if (this.#folded) return this.#folded;
    this.#folded = this.#entries.map((entry) => {
      const label = foldGerman(entry.label);
      return { label, paired: pairApart(label) };
    });
    return this.#folded;
  }

  #renderingRank(path: string): number {
    if (!this.#preferred) return 0;
    return path.split('/').slice(0, -1).includes(this.#preferred) ? 0 : 1;
  }

  /**
   * Prefer one rendering when several hold the same file name. Ordering only:
   * nothing is filtered out, so a symbol that exists in just one folder stays
   * reachable. Pass null to go back to no preference.
   */
  preferRendering(segment: string | null): void {
    const preferred = segment?.trim() || null;
    if (preferred === this.#preferred) return;
    this.#preferred = preferred;
    // What a stored name resolves to may just have changed, so whoever drew
    // one is told the way a folder change tells them.
    this.#emit();
  }

  /** The rendering currently preferred, or null. */
  get preferredRendering(): string | null {
    return this.#preferred;
  }

  /**
   * Which folders say what a symbol *is*, per path.
   *
   * METACOM has no categories to hand out: filenames and the folders above them
   * are the whole of the metadata, which is why this is derived rather than
   * fetched. Two kinds of segment are thrown away and everything left is kept:
   *
   * - **The ones that only name a rendering.** `renderings()` already works
   *   out which those are, and they say which copy of a symbol you are looking
   *   at, never what it is a picture of.
   * - **The ones every file is under.** That is the collection itself. „METACOM
   *   9" on all nine thousand words is not a category; it is the name of the
   *   box they came in, and a tag that is true of everything sorts nothing.
   *
   * What is left is the person's own folder names, in their own language, as
   * good as their copy is organised — which for a stock distribution is
   * METACOM's own grouping, and for a folder somebody rearranged is theirs.
   * This package has no way to tell those apart and does not try to: it reports
   * what the folders say, and the host decides whether to suggest it.
   *
   * Built once per index and dropped with it. Deriving it costs two passes over
   * every entry, which is a search's worth of work done once rather than a
   * little of it on every keystroke.
   */
  #categoriesOf(): Map<string, readonly string[]> {
    if (this.#categories) return this.#categories;

    const renderings = new Set(this.renderings().map((r) => r.segment));
    const counts = new Map<string, number>();
    for (const entry of this.#entries) {
      for (const segment of new Set(entry.path.split('/').slice(0, -1))) {
        counts.set(segment, (counts.get(segment) ?? 0) + 1);
      }
    }

    const total = this.#entries.length;
    const built = new Map<string, readonly string[]>();
    for (const entry of this.#entries) {
      const kept = entry.path.split('/').slice(0, -1)
        .filter((segment) => !renderings.has(segment) && (counts.get(segment) ?? 0) < total);
      if (kept.length > 0) built.set(entry.path, kept);
    }
    this.#categories = built;
    return built;
  }

  /**
   * The folders that tell identical file names apart, with how many names each
   * one covers.
   *
   * METACOM ships its symbols several times over — with and without a frame,
   * with and without the word printed on the picture — as parallel folders
   * holding the same file names. Only the segments that *differ* within a group
   * of same-named files identify a rendering: the ones every copy shares are
   * the collection root and the category, which say nothing about which
   * rendering you are looking at.
   *
   * Derived from the index rather than from a list of known folder names,
   * because a user's copy is theirs: renamed, partial, or organised for a
   * language this package has never seen.
   */
  renderings(): { segment: string; count: number }[] {
    /*
     * Cached with the index, and copied out.
     *
     * `SymbolePanel` reads this through a `$derived` that depends on the
     * provider's status, so it is recomputed every time the provider says
     * anything — and it costs two passes over every entry, around 27 ms over
     * 40,000 of them. #categoriesOf asks for it as well. The answer is a
     * function of the index and nothing else, so it is worked out once per
     * index like the rest of the derived tables here.
     *
     * A copy rather than the array itself: this is a public method whose
     * answer a caller may sort or splice, and the cache must not be what gets
     * reordered.
     */
    if (this.#renderingList) return this.#renderingList.map((one) => ({ ...one }));
    const byName = new Map<string, string[][]>();
    for (const entry of this.#entries) {
      const segments = entry.path.split('/');
      const name = (segments.pop() ?? '').toLowerCase();
      const group = byName.get(name);
      if (group) group.push(segments);
      else byName.set(name, [segments]);
    }

    const counts = new Map<string, number>();
    for (const group of byName.values()) {
      if (group.length < 2) continue;
      const shared = group.reduce((common, segments) =>
        common.filter((segment) => segments.includes(segment)));
      for (const segments of group) {
        for (const segment of new Set(segments)) {
          if (shared.includes(segment)) continue;
          counts.set(segment, (counts.get(segment) ?? 0) + 1);
        }
      }
    }

    this.#renderingList = [...counts]
      .map(([segment, count]) => ({ segment, count }))
      .sort((a, b) => b.count - a.count || a.segment.localeCompare(b.segment));
    return this.#renderingList.map((one) => ({ ...one }));
  }

  /* ------------------------------------------------------------- image ---- */

  /**
   * The id behind a stored name — or null when nothing here answers to it.
   *
   * This exists for consumers whose *stored* references are names rather than
   * paths: a name survives the collection moving to another disk or machine,
   * where a path is a fact about one copy. Reading such a reference back needs
   * exactly this lookup, and nothing public offered it — `search()` ranks and
   * truncates, which is right for a search box and wrong for resolution, where
   * a miss must mean "not there" and never "outranked".
   *
   * Two shapes arrive. A bare name — `Apfel_rot-02` — matches the file with
   * exactly that stem: the original reference shape, written by every document
   * that exists, so it stays valid forever. A name carrying a `/` —
   * `PNG_ohne_Rahmen/ja` — also says which *rendering* was meant: METACOM
   * ships parallel folders holding identical file names, and the stem alone
   * cannot tell them apart. It matches the entry whose extension-stripped path
   * *is* that name or ends with `/` + that name, whatever sits above it —
   * the folders are part of a METACOM distribution while everything above
   * them only names one copy of it.
   *
   * The two id shapes this index itself produces are why both comparisons
   * exist and why a miss sheds its leftmost segment and tries again: a picked
   * directory handle indexes paths without the root ("PNG_ohne_Rahmen/ja.png"),
   * a file list indexes them with it ("METACOM_9/PNG_ohne_Rahmen/ja.png"), and
   * a zip does whatever the zip was made to do. A name written against one
   * shape has to find the same picture in any other, so the qualified match is
   * tried most-specific first and the bare stem — the rule every old document
   * already relies on — is where the walk ends. The right symbol in another
   * rendering beats a placeholder.
   *
   * Exact per candidate, including case. The names come out of this same
   * index via the consumer's own stem-stripping, so a case difference is a
   * real difference — and a forgiving match could hand back the wrong
   * licensed artwork, which is worse than a placeholder.
   */
  idForName(name: string): string | null {
    let candidate = name;
    for (;;) {
      const hit = candidate.includes('/')
        ? this.#idForPath(candidate)
        : this.#idForStem(candidate);
      if (hit) return hit;
      const cut = candidate.indexOf('/');
      if (cut < 0) return null;
      candidate = candidate.slice(cut + 1);
    }
  }

  /*
   * Both sides composed before they are compared, and that is not the
   * forgiveness the paragraph above refuses. A name and a path that differ
   * only in Unicode normalisation are the same characters: "Äpfel" written by
   * a keyboard and "Äpfel" read off a Mac disk, where file names are stored
   * decomposed. A collection copied between the two - which is exactly the
   * move a stored name exists to survive - would otherwise turn every umlaut
   * in it into a placeholder. Case and everything else stay exact.
   */
  #idForPath(path: string): string | null {
    const wanted = path.normalize('NFC');
    const suffix = '/' + wanted;
    /*
     * Only the entries whose own file name is this name's last segment, which
     * is every entry that could possibly answer: a match is the whole stripped
     * path or it ends with `/` + the name, and both end with the name's last
     * segment. The group is in index order, so the first member that matches
     * is the same entry the walk over all of them used to return.
     */
    const matches = (this.#stems().get(lastSegment(wanted)) ?? []).filter((entry) => {
      const stripped = entry.path.replace(IMAGE_EXT, '').normalize('NFC');
      return stripped === wanted || stripped.endsWith(suffix);
    });
    // A name that stops above the rendering - "Essen/ja" - is as bare about it
    // as a stem, and is answered the way #idForStem answers one.
    return (matches.find((entry) => this.#renderingRank(entry.path) === 0) ?? matches[0])?.path ?? null;
  }

  /*
   * A bare name names every copy of a file, one per rendering, and which of
   * them it means is the one place the preference decides resolution rather
   * than a search: still exact, since every candidate has that very name, and
   * still the first in index order when nothing is preferred or the preferred
   * rendering has no copy. Without it a Sammlung of bare names - every one
   * written before folders could be said, and every one read from a format
   * that names a picture by its file alone - draws whichever rendering the
   * folder walk met first, frame and printed caption included.
   */
  #idForStem(stem: string): string | null {
    if (!stem) return null;
    const group = this.#stems().get(stem.normalize('NFC'));
    if (!group?.length) return null;
    return (group.find((entry) => this.#renderingRank(entry.path) === 0) ?? group[0]).path;
  }

  /**
   * The id behind a bare name whose case another program changed - or null.
   *
   * `idForName` is exact, and stays so. This is for the one caller that cannot
   * be: a name written back by a program that keeps its own spelling of it.
   * MetaTalk names every METACOM picture in lower case - "heizungsw" for
   * `heizungSW.png`, "sofa" for `Sofa.png` - and the talker draws nothing for
   * a name with a capital in it, so a vocabulary read off a talker holds the
   * lower-case name of every picture whose file has one.
   *
   * The concern `idForName` states - a forgiving match handing back the wrong
   * licensed artwork - is answered rather than set aside: a name that more
   * than one file answers to when case is ignored is null, never a guess.
   * METACOM 9 has no such pair among its 17,114 names (2026-12-03), so the
   * refusal is for a collection that does. An exact match is not looked for
   * here; ask `idForName` first.
   *
   * Bare names only: a folder-qualified name was written by something that
   * read this index, and kept its case.
   */
  idForNameIgnoringCase(name: string): string | null {
    if (!name || name.includes('/')) return null;
    const stems = this.#foldedStems().get(name.normalize('NFC').toLowerCase());
    return stems?.length === 1 ? this.#idForStem(stems[0]) : null;
  }

  #foldedStems(): Map<string, string[]> {
    if (this.#byFoldedStem) return this.#byFoldedStem;
    const built = new Map<string, string[]>();
    for (const stem of this.#stems().keys()) {
      const key = stem.toLowerCase();
      const group = built.get(key);
      if (group) group.push(stem);
      else built.set(key, [stem]);
    }
    this.#byFoldedStem = built;
    return built;
  }

  /*
   * The entries behind each file name, in index order.
   *
   * This is the shape `idForName` always wanted. Both lookups above were a
   * walk over every entry, composing and extension-stripping each one as they
   * went — around 45 ms over a 68,000-file collection, measured, and paid per
   * reference rather than per search. That is the cost a host meets when it
   * opens something saved: a sheet of thirty symbols whose stored paths no
   * longer match this copy of the folder asked thirty times, and the second
   * second of that wait is the person watching an empty page.
   *
   * Keyed on the NFC-composed stem with its case intact, because that is the
   * comparison `idForName` documents: composed so that a name typed on a
   * keyboard finds a file written decomposed on a Mac disk, and case-exact
   * because a case difference is a real difference between two licensed files.
   */
  #stems(): Map<string, MetacomEntry[]> {
    if (this.#byStem) return this.#byStem;
    const built = new Map<string, MetacomEntry[]>();
    for (const entry of this.#entries) {
      const key = lastSegment(entry.path).replace(IMAGE_EXT, '').normalize('NFC');
      const group = built.get(key);
      if (group) group.push(entry);
      else built.set(key, [entry]);
    }
    this.#byStem = built;
    return built;
  }

  async getImageUrl(id: string): Promise<string | null> {
    const live = this.#objectUrls.get(id);
    if (live) return live;
    const pending = this.#pending.get(id);
    if (pending) return pending;

    const task = this.#readUrl(id, this.#generation).finally(() => {
      // Only its own entry: #revokeAll may have cleared it and a newer read
      // of the same id may be in its place.
      if (this.#pending.get(id) === task) this.#pending.delete(id);
    });
    this.#pending.set(id, task);
    return task;
  }

  async #readUrl(id: string, generation: number): Promise<string | null> {
    const blob = await this.#readBlob(id);
    if (!blob) return null;
    // Read from a folder this provider has since let go of. See #generation.
    if (generation !== this.#generation) return null;

    // Bound the live set: object URLs hold their blob in memory until revoked.
    if (this.#objectUrls.size >= MAX_LIVE_URLS) {
      const oldest = this.#objectUrls.keys().next().value;
      if (oldest !== undefined) {
        URL.revokeObjectURL(this.#objectUrls.get(oldest)!);
        this.#objectUrls.delete(oldest);
      }
    }

    const url = URL.createObjectURL(blob);
    this.#objectUrls.set(id, url);
    return url;
  }

  /**
   * The only place licensed bytes are touched, and they go straight into an
   * object URL. Nothing else in this package receives a Blob from here.
   */
  async #readBlob(path: string): Promise<Blob | null> {
    const source = this.#source;
    try {
      if (source.kind === 'handle') {
        const segments = path.split('/').filter(Boolean);
        const dir = await this.#dirFor(source.handle, segments.slice(0, -1));
        const fileHandle = await dir.getFileHandle(segments[segments.length - 1]);
        return await fileHandle.getFile();
      }
      if (source.kind === 'files') return source.files.get(path) ?? null;
      if (source.kind === 'zip') return (await source.zip.file(path)?.async('blob')) ?? null;
      if (source.kind === 'packed') return (await (await this.#unpacked()).file(path)?.async('blob')) ?? null;
    } catch {
      /* A refused read looks like any other failed one from here, and a
         withdrawn permission is one. checkAccess() tells the two apart. */
      void this.checkAccess();
      return null;
    }
    return null;
  }

  /** The folder a picture lies in, opened once and then remembered. */
  async #dirFor(
    root: FileSystemDirectoryHandle, segments: string[],
  ): Promise<FileSystemDirectoryHandle> {
    let dir = Promise.resolve(root);
    let at = '';
    for (const segment of segments) {
      at = at ? `${at}/${segment}` : segment;
      const known = this.#dirs.get(at);
      if (known) { dir = known; continue; }
      const opening = dir.then((inside) => inside.getDirectoryHandle(segment));
      this.#dirs.set(at, opening);
      /* A folder that could not be opened is not an answer worth keeping — and
         the rejection is handled here as well as by the caller, so a miss is
         not an unhandled one. */
      opening.catch(() => { if (this.#dirs.get(at) === opening) this.#dirs.delete(at); });
      dir = opening;
    }
    return dir;
  }

  async labelFor(id: string): Promise<string | null> {
    return this.#byPath.get(id)?.label ?? null;
  }

  #revokeAll(): void {
    for (const url of this.#objectUrls.values()) URL.revokeObjectURL(url);
    this.#objectUrls.clear();
    /* And every read still under way, which would otherwise put a URL back
       into the map just emptied. See #generation. */
    this.#generation += 1;
    this.#pending.clear();
    /* With the pictures, because a remembered folder belongs to the source that
       was replaced: kept, it would read yesterday's collection. */
    this.#dirs.clear();
  }
}

/* ------------------------------------------------------------- helpers --- */

/**
 * Every image file under a folder, in the order a depth-first walk meets them.
 *
 * **The subfolders are read at the same time, and the order is the order all
 * the same.** Reading one was the whole cost of setting up: a folder opened
 * through the File System Access API is a question put to the browser process
 * and answered over IPC — measured at around 30 ms in the household whose copy
 * holds 68,000 files (see #dirs) — and walking a collection's few hundred
 * folders strictly one after another spends all of that waiting, with nothing
 * else in flight. Nothing about the answers depends on the order they arrive
 * in, so a subfolder's read starts as soon as the entry naming it is met,
 * while the rest of the parent is still being listed.
 *
 * What the order still is, exactly: entries are collected per folder in
 * iteration order, a file as itself and a subfolder as the promise of its
 * subtree, and that list is flattened in that same order once the reads have
 * landed. So a file listed after a subfolder still comes after that whole
 * subtree, which is what the sequential walk did. This matters beyond
 * tidiness — `idForName` answers with the first entry of a group (in the preferred
 * rendering, when one is) and
 * `renderings` breaks ties on it, so a different order would resolve an old
 * stored name to a different rendering of the same symbol.
 *
 * `found` is called as each file is *met*, not as the list is assembled, so a
 * panel counting its way to ten thousand still counts while the reads overlap.
 *
 * How much is in flight at once is the tree's own width: one folder's
 * subfolders start together, and theirs in turn. For a symbol collection —
 * a handful of rendering folders over a few dozen categories — that is a few
 * hundred reads, which is what makes the IPC round trips overlap rather than
 * queue.
 */
async function walk(
  dir: FileSystemDirectoryHandle, prefix: string, found?: () => void,
): Promise<MetacomEntry[]> {
  const parts: (MetacomEntry | Promise<MetacomEntry[]>)[] = [];
  for await (const [name, handle] of dir.entries()) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === 'directory') {
      parts.push(walk(handle as FileSystemDirectoryHandle, path, found));
    } else if (IMAGE_EXT.test(name)) {
      parts.push(makeEntry(path));
      found?.();
    }
  }

  const out: MetacomEntry[] = [];
  for (const part of parts) {
    if (!(part instanceof Promise)) { out.push(part); continue; }
    // One at a time rather than a spread: a subtree can hold tens of thousands
    // of entries, and `push(...subtree)` passes every one of them as an
    // argument — which is how a large collection would end in a stack overflow
    // instead of an index.
    for (const entry of await part) out.push(entry);
  }
  return out;
}

/**
 * Whether two handles are one folder on disk.
 *
 * Asked of the browser rather than of `===`: a handle read back out of
 * IndexedDB is a new object every time, and so is one a host carries over.
 * Anything that cannot answer — a handle from before `isSameEntry`, or none
 * at all — is a different folder, because the cost of being wrong that way is
 * one walk, and the cost the other way is the wrong licensed artwork.
 */
async function sameFolder(known: unknown, handle: FileSystemDirectoryHandle): Promise<boolean> {
  if (!known) return false;
  if (known === handle) return true;
  const asked = known as Partial<FileSystemHandle>;
  if (typeof asked.isSameEntry !== 'function') return false;
  try {
    return await asked.isSameEntry(handle);
  } catch {
    return false;
  }
}

const firstSegment = (path: string) => path.split('/')[0] ?? 'METACOM';

/** The file name at the end of a path — the part a stored name has to match. */
const lastSegment = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** A file name METACOM's own download carries, e.g. `METACOM_9_Desktop.zip`. */
const METACOM_ZIP = /metacom[^/]*\.zip$/i;

/**
 * The METACOM archive lying at the top of a chosen folder, if that is what
 * the folder is for.
 *
 * Only when the folder is not itself METACOM and holds no unpacked METACOM
 * folder beside the archive: somebody who unpacked the download and kept the
 * ZIP should get the folder, which is faster to read and needs no unpacking
 * on every visit.
 */
async function zipInside(dir: FileSystemDirectoryHandle): Promise<string | null> {
  if (/metacom/i.test(dir.name)) return null;
  let found: string | null = null;
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === 'directory' && /metacom/i.test(name)) return null;
    if (handle.kind === 'file' && !found && METACOM_ZIP.test(name)) found = name;
  }
  return found;
}

/** The same question of a folder handed over as a file list (Safari, Firefox). */
function zipAmong(files: File[]): File | null {
  const path = (file: File) => (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
  const top = files.filter((file) => path(file).split('/').length <= 2);
  if (files.some((file) => /metacom/i.test(path(file).split('/')[0] ?? ''))) return null;
  if (files.some((file) => { const parts = path(file).split('/'); return parts.length > 2 && /metacom/i.test(parts[1]!); })) return null;
  return top.find((file) => METACOM_ZIP.test(path(file))) ?? null;
}

/**
 * A run-together pair of negation words, split apart: `"nichtkein"` becomes
 * `"nicht kein"`. Null for everything else, which is nearly everything.
 *
 * The label is already folded. scoreLabel then reads the result the way it
 * already reads "nicht binaer" - the query, and then more - so the pair stops
 * being punished for a slash a filename could not hold.
 *
 * What this refuses is the point of it:
 *
 *   "nichtbinaer" is a compound, not a pair. "binaer" is not a negation word,
 *   so no split is found and the label keeps the bare-prefix score the ladder
 *   already gave it. The same goes for "nichtkauen" and "nichtkomisch", and
 *   for "apfelsaft", which is not a way of writing "Apfel".
 *
 *   "nichte" is a niece and "nichts" is "nothing". Neither "e" nor "s" is a
 *   word at all, let alone a negation, so a search for negation cannot put
 *   either of them above the symbol it is looking for.
 *
 * Both halves are checked, so the split reads the same from either side: a
 * search for "kein" reaches "nichtkein" too, which it could only do as a bare
 * substring before.
 */
function pairApart(label: string): string | null {
  // A label that already carries a separator has nothing run together in it,
  // and every pair is two short words - so this walks a handful of positions
  // on a handful of labels rather than every index on every search.
  if (label.length > 24 || /[\s\-_/]/.test(label)) return null;
  for (let cut = 1; cut < label.length; cut++) {
    const head = label.slice(0, cut);
    const tail = label.slice(cut);
    if (NEGATIONS.has(head) && NEGATIONS.has(tail)) return `${head} ${tail}`;
  }
  return null;
}

/**
 * Turns "Essen/Obst/Apfel_rot-02.png" into a label of "Apfel rot". METACOM
 * filenames are the only metadata available, so this cleanup is what search
 * quality rests on.
 *
 * The label is the whole of it. An entry used to carry a pre-split `terms`
 * list beside it, and search() scored those words as though each were a label
 * of its own - which made every compound an exact match for any word in it.
 * The split is not gone, it moved back to where it belongs: scoreLabel does it
 * on the folded label and knows that a word of a label is worth less than the
 * label. Nothing else read the field, and an index the browser keeps on disk is
 * better off without a copy of what can be derived from the line above it.
 */
function makeEntry(path: string): MetacomEntry {
  const base = path.split('/').pop() ?? path;
  const stem = base.replace(IMAGE_EXT, '');

  /*
   * Composed, because the label is shown and searched while the path is not.
   * A file name off a Mac disk, or out of a ZIP made on one, is decomposed:
   * "Ä" is two code points. It renders the same, and it is not the same
   * string - so a host comparing a label against its own text, or splitting
   * it per character, sees a difference nobody can see. The path keeps the
   * bytes the source gave it, because the path is what opens the file.
   */
  const label = stem
    .normalize('NFC')
    .replace(/[_]+/g, ' ')
    .replace(/(?<=\D)-(?=\D)/g, ' ')
    .replace(/[-\s]*\d+\s*$/, '') // trailing variant numbers: "Apfel-02" -> "Apfel"
    .replace(/\s+/g, ' ')
    .trim() || stem;

  return { path, label };
}
