/**
 * Regression & feature tests for Windows DirectoryBrowser fixes:
 *  1. Deduplicating canonical target paths (Windows NTFS legacy junctions like `Documents and Settings` -> `Users`,
 *     `Default User` -> `Default`, `My Documents` -> `Documents`) and guaranteeing strictly unique React keys so
 *     navigating upward never leaves orphaned zombie DOM buttons above `↑ ..`.
 *  2. Windows drive-root -> drives list (`__drives__` / This PC) navigation, header drive switcher, OK/mkdir guards,
 *     locked `minRootPath` boundary enforcement, and zero regression on POSIX macOS/Linux roots.
 *  3. Windows path helpers (`D:` vs `D:\`, backslashes, trailing slashes, UNC, `~` with Windows home, `parentPath`).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const makeTestPlugin = (): Plugin => ({
  name: 'test-win-dir-browser-shim',
  setup(b) {
    b.onResolve({ filter: /\.module\.css$/ }, (args) => ({ path: args.path, namespace: 'css-module' }))
    b.onLoad({ filter: /.*/, namespace: 'css-module' }, () => ({
      contents: 'export default new Proxy({}, { get: (_t, p) => String(p) });',
      loader: 'js',
    }))
    b.onLoad({ filter: /src\/ui\/index\.tsx$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8')
        .replace("import { createPortal } from 'react-dom'", 'const createPortal = (node: ReactNode) => node')
        .replace('document.body', 'null as unknown as Element'),
      loader: 'tsx',
    }))
    b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-svg',
    }))
    b.onLoad({ filter: /.*/, namespace: 'raw-svg' }, (args) => ({
      contents: readFileSync(args.path, 'utf8'),
      loader: 'text',
    }))
    b.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
      const zhNames = readdirSync(resolve(webRoot, 'src/i18n/zh')).filter((f) => f.endsWith('.ts'))
      const enNames = readdirSync(resolve(webRoot, 'src/i18n/en')).filter((f) => f.endsWith('.ts'))
      const imports = [
        ...zhNames.map((f, i) => `import zh_${i} from '../i18n/zh/${f}'`),
        ...enNames.map((f, i) => `import en_${i} from '../i18n/en/${f}'`),
      ].join('\n')
      const zhObj = `{ ${zhNames.map((f, i) => `'${f}': zh_${i}`).join(', ')} }`
      const enObj = `{ ${enNames.map((f, i) => `'${f}': en_${i}`).join(', ')} }`
      const src = readFileSync(args.path, 'utf8')
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/zh\/\*\.ts['"][^)]*\)/, zhObj)
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/en\/\*\.ts['"][^)]*\)/, enObj)
      return { contents: `${imports}\n${src}`, loader: 'tsx' }
    })
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

async function loadHarness() {
  const code = `
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import {
      DirectoryBrowser,
      WORKSPACE_DRIVES_ROOT,
      dedupeDirEntries,
      filterDirEntries,
      formatDirInput,
      isDrivesRootPath,
      splitDirInput,
      stripTrailingSep,
      type WorkspaceListing,
    } from './src/features/chat/DirectoryBrowser.tsx'
    import { basenameOf, parentPath, workspaceRows } from './src/features/chat/workspaces.ts'

    export {
      WORKSPACE_DRIVES_ROOT,
      dedupeDirEntries,
      filterDirEntries,
      formatDirInput,
      isDrivesRootPath,
      splitDirInput,
      stripTrailingSep,
      basenameOf,
      parentPath,
      workspaceRows,
    }

    function withMockedStates<T>(
      override: (idx: number, init: unknown) => { hit: true; value: unknown } | { hit: false },
      fn: () => T,
    ): T {
      const internals = (React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown }
      }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
      if (!internals) throw new Error('React internals missing')
      let idx = 0
      const prevH = internals.H
      internals.H = {
        readContext: (ctx: React.Context<unknown>) => (ctx as unknown as { _currentValue: unknown })._currentValue,
        useContext: (ctx: React.Context<unknown>) => (ctx as unknown as { _currentValue: unknown })._currentValue,
        useState: (init: unknown) => {
          const cur = idx++
          const res = override(cur, init)
          if (res.hit) return [res.value, () => {}]
          return [typeof init === 'function' ? (init as () => unknown)() : init, () => {}]
        },
        useMemo: (fn2: () => unknown) => fn2(),
        useCallback: (fn2: unknown) => fn2,
        useRef: (v: unknown) => ({ current: v }),
        useEffect: () => {},
        useLayoutEffect: () => {},
        useId: () => 'test-id',
        useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot(),
      }
      try {
        return fn()
      } finally {
        internals.H = prevH
      }
    }

    function collectOptionKeys(node: unknown, out: Array<{ key: string | null; idx?: number; isParent?: boolean; isDrive?: boolean; title?: string }>): void {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const child of node) collectOptionKeys(child, out)
        return
      }
      const el = node as { type?: unknown; key?: string | null; props?: Record<string, unknown> }
      if (el.type === 'button' && el.props?.role === 'option') {
        out.push({
          key: el.key ?? null,
          idx: typeof el.props['data-dir-idx'] === 'number' ? el.props['data-dir-idx'] : undefined,
          isParent: el.props['data-dir-parent'] === 'true',
          isDrive: el.props['data-dir-drive'] === 'true',
          title: typeof el.props.title === 'string' ? el.props.title : undefined,
        })
      }
      if (el.props?.children !== undefined) collectOptionKeys(el.props.children, out)
    }

    export function inspectDirectoryBrowser(opts: {
      minRootPath?: string
      listing: WorkspaceListing
      pathInput?: string | null
    }) {
      const el = withMockedStates(
        (idx) => idx === 0
          ? { hit: true, value: opts.listing }
          : idx === 1
            ? { hit: true, value: opts.pathInput ?? null }
            : { hit: false },
        () => DirectoryBrowser({
          open: true,
          deviceId: 'dev_win',
          startPath: opts.listing.path,
          minRootPath: opts.minRootPath,
          onClose: () => {},
          onOpen: () => {},
        }),
      )
      const options: Array<{ key: string | null; idx?: number; isParent?: boolean; isDrive?: boolean; title?: string }> = []
      collectOptionKeys(el, options)
      return {
        html: renderToStaticMarkup(<>{el}</>),
        options,
      }
    }
  `
  const out = await build({
    stdin: { contents: code, resolveDir: webRoot, loader: 'tsx' },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    plugins: [makeTestPlugin()],
    loader: { '.css': 'empty', '.svg': 'text' },
    alias: { zod: resolve(here, '../node_modules/zod') },
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
    banner: { js: cjsBanner },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<{
    WORKSPACE_DRIVES_ROOT: string
    dedupeDirEntries: <T extends { name: string; path: string; hidden?: boolean; kind?: 'dir' | 'drive' }>(entries: readonly T[], currentPath?: string) => T[]
    filterDirEntries: <T extends { name: string }>(entries: readonly T[], filter: string) => T[]
    formatDirInput: (p: string) => string
    isDrivesRootPath: (p: string | undefined | null) => boolean
    splitDirInput: (raw: string, home?: string) => { dir: string | null; filter: string; targetPath: string | null }
    stripTrailingSep: (p: string) => string
    basenameOf: (p: string) => string
    parentPath: (p: string) => string
    workspaceRows: (d: string | undefined, r: readonly string[], c: string | undefined) => Array<{ path: string; name: string; suffix: string; isDefault: boolean; current: boolean }>
    inspectDirectoryBrowser: (opts: {
      minRootPath?: string
      listing: {
        path: string
        kind?: 'dir' | 'drives'
        drivesRoot?: string
        home?: string
        parent?: string
        crumbs: Array<{ name: string; path: string }>
        entries: Array<{ name: string; path: string; hidden?: boolean; kind?: 'dir' | 'drive' }>
      }
      pathInput?: string | null
    }) => {
      html: string
      options: Array<{ key: string | null; idx?: number; isParent?: boolean; isDrive?: boolean; title?: string }>
    }
  }>
}

test('Windows path helpers handle bare drives, drive roots, trailing slashes, UNC, and parentPath cleanly', async () => {
  const m = await loadHarness()

  assert.equal(m.isDrivesRootPath(m.WORKSPACE_DRIVES_ROOT), true)
  assert.equal(m.isDrivesRootPath('D:\\'), false)

  // formatDirInput
  assert.equal(m.formatDirInput(m.WORKSPACE_DRIVES_ROOT), '')
  assert.equal(m.formatDirInput('d:'), 'D:\\')
  assert.equal(m.formatDirInput('D:'), 'D:\\')
  assert.equal(m.formatDirInput('D:\\'), 'D:\\')
  assert.equal(m.formatDirInput('D:/'), 'D:/')
  assert.equal(m.formatDirInput('D:\\Demo_Code\\Sample-Data_01'), 'D:\\Demo_Code\\Sample-Data_01\\')
  assert.equal(m.formatDirInput('D:\\Demo_Code\\Sample-Data_01\\'), 'D:\\Demo_Code\\Sample-Data_01\\')
  assert.equal(m.formatDirInput('c:/work/app'), 'c:/work/app/')

  // stripTrailingSep
  assert.equal(m.stripTrailingSep('D:\\'), 'D:\\')
  assert.equal(m.stripTrailingSep('D:\\\\\\'), 'D:\\')
  assert.equal(m.stripTrailingSep('D:\\Demo_Code\\Sample-Data_01\\'), 'D:\\Demo_Code\\Sample-Data_01')
  assert.equal(m.stripTrailingSep('\\\\server\\share\\'), '\\\\server\\share')

  // splitDirInput
  assert.deepEqual(m.splitDirInput('d:'), { dir: 'D:\\', filter: '', targetPath: 'D:\\' })
  assert.deepEqual(m.splitDirInput('D:'), { dir: 'D:\\', filter: '', targetPath: 'D:\\' })
  assert.deepEqual(m.splitDirInput('D:\\'), { dir: 'D:\\', filter: '', targetPath: 'D:\\' })
  assert.deepEqual(m.splitDirInput('D:\\\\'), { dir: 'D:\\', filter: '', targetPath: 'D:\\' })
  assert.deepEqual(m.splitDirInput('D:\\Demo_Code\\Sample-Data_01\\'), {
    dir: 'D:\\Demo_Code\\Sample-Data_01',
    filter: '',
    targetPath: 'D:\\Demo_Code\\Sample-Data_01',
  })
  assert.deepEqual(m.splitDirInput('D:\\Demo_Code\\Sample'), {
    dir: 'D:\\Demo_Code',
    filter: 'Sample',
    targetPath: 'D:\\Demo_Code\\Sample',
  })
  assert.deepEqual(m.splitDirInput('D:\\Demo'), { dir: 'D:\\', filter: 'Demo', targetPath: 'D:\\Demo' })
  assert.deepEqual(m.splitDirInput('~/Documents', 'C:\\Users\\alice'), {
    dir: 'C:\\Users\\alice',
    filter: 'Documents',
    targetPath: 'C:\\Users\\alice\\Documents',
  })
  assert.deepEqual(m.splitDirInput('D:\\Demo_Code\\..'), { dir: null, filter: '', targetPath: null })

  // workspaces.ts parentPath & workspaceRows on Windows paths
  assert.equal(m.parentPath('D:\\'), '')
  assert.equal(m.parentPath('D:\\Demo_Code'), 'D:\\')
  assert.equal(m.parentPath('D:\\Demo_Code\\Sample-Data_01'), 'D:\\Demo_Code')
  assert.equal(m.parentPath('\\\\server\\share'), '')
  assert.equal(m.parentPath('\\\\server\\share\\repo'), '\\\\server\\share')
  assert.equal(m.parentPath('/x'), '')
  assert.equal(m.parentPath('/Users/alice/code'), '/Users/alice')
  const rows = m.workspaceRows('D:\\Demo_Code', ['d:/demo_code/', 'D:\\'], 'D:\\Demo_Code\\')
  assert.equal(rows.length, 2)
  assert.equal(rows[0]!.suffix, 'D:\\')
  assert.equal(rows[1]!.suffix, '')
})

test('dedupeDirEntries eliminates duplicate Windows NTFS legacy junctions and guarantees unique React keys', async () => {
  const m = await loadHarness()

  // Simulate an older Windows node returning NTFS junctions alongside their real sibling folders:
  // C:\ -> `Documents and Settings` (junction -> C:\Users) + `Users` (real)
  const cRoot = m.dedupeDirEntries([
    { name: 'Documents and Settings', path: 'C:\\Users' },
    { name: 'Program Files', path: 'C:\\Program Files' },
    { name: 'Users', path: 'C:\\Users' },
    { name: 'Windows', path: 'C:\\Windows' },
  ], 'C:\\')
  assert.deepEqual(cRoot.map((e) => e.name), ['Program Files', 'Users', 'Windows'])

  // C:\Users -> `Default` (real) + `Default User` (junction -> C:\Users\Default)
  const cUsers = m.dedupeDirEntries([
    { name: 'Default', path: 'C:\\Users\\Default' },
    { name: 'Default User', path: 'c:/users/default/' },
    { name: 'Public', path: 'C:\\Users\\Public' },
  ], 'C:\\Users')
  assert.deepEqual(cUsers.map((e) => e.name), ['Default', 'Public'])

  // C:\Users\alice -> `Documents` (real) + `My Documents` (junction -> C:\Users\alice\Documents)
  const cHome = m.dedupeDirEntries([
    { name: 'Desktop', path: 'C:\\Users\\alice\\Desktop' },
    { name: 'Documents', path: 'C:\\Users\\alice\\Documents' },
    { name: 'My Documents', path: 'C:\\Users\\alice\\Documents' },
  ], 'C:\\Users\\alice')
  assert.deepEqual(cHome.map((e) => e.name), ['Desktop', 'Documents'])

  // Inspect rendered option React keys across the navigation sequence:
  // C:\Users\alice -> C:\Users -> C:\ -> D:\Demo_Code\Sample-Data_01
  for (const scenario of [
    {
      path: 'C:\\Users\\alice',
      parent: 'C:\\Users',
      entries: [
        { name: 'Documents', path: 'C:\\Users\\alice\\Documents' },
        { name: 'My Documents', path: 'C:\\Users\\alice\\Documents' },
      ],
    },
    {
      path: 'C:\\Users',
      parent: 'C:\\',
      entries: [
        { name: 'Default', path: 'C:\\Users\\Default' },
        { name: 'Default User', path: 'C:\\Users\\Default' },
      ],
    },
    {
      path: 'C:\\',
      parent: m.WORKSPACE_DRIVES_ROOT,
      drivesRoot: m.WORKSPACE_DRIVES_ROOT,
      entries: [
        { name: 'Documents and Settings', path: 'C:\\Users' },
        { name: 'Users', path: 'C:\\Users' },
      ],
    },
    {
      path: 'D:\\Demo_Code\\Sample-Data_01',
      parent: 'D:\\Demo_Code',
      drivesRoot: m.WORKSPACE_DRIVES_ROOT,
      entries: [
        { name: '__pycache__', path: 'D:\\Demo_Code\\Sample-Data_01\\__pycache__' },
        { name: 'Dataset_2026-10-11', path: 'D:\\Demo_Code\\Sample-Data_01\\Dataset_2026-10-11' },
      ],
    },
  ]) {
    const res = m.inspectDirectoryBrowser({
      listing: {
        path: scenario.path,
        parent: scenario.parent,
        drivesRoot: scenario.drivesRoot,
        crumbs: [],
        entries: scenario.entries,
      },
    })
    const keys = res.options.map((o) => o.key)
    assert.equal(new Set(keys).size, keys.length, `${scenario.path}: every option must have a unique React key`)
    assert.equal(res.options[0]?.isParent, true, `${scenario.path}: parent .. row must always be first (idx 0)`)
    assert.equal(res.options[0]?.idx, 0)
    assert.doesNotMatch(res.html, /Documents and Settings/, `${scenario.path}: redundant junction alias must be deduped`)
  }
})

test('DirectoryBrowser renders Windows drive root -> Drives (This PC) hierarchy and keeps POSIX root unchanged', async () => {
  const m = await loadHarness()

  // 1. At Windows drive root D:\: `↑ ..` points to Drives with localized This PC hint, header drive button shown, OK enabled.
  const driveRoot = m.inspectDirectoryBrowser({
    listing: {
      path: 'D:\\',
      parent: m.WORKSPACE_DRIVES_ROOT,
      drivesRoot: m.WORKSPACE_DRIVES_ROOT,
      home: 'C:\\Users\\alice',
      crumbs: [{ name: 'D:\\', path: 'D:\\' }],
      entries: [{ name: 'Demo_Code', path: 'D:\\Demo_Code' }],
    },
  })
  assert.match(driveRoot.html, /class="aa-dir-path-input"[^>]*value="D:\\"/)
  assert.match(driveRoot.html, /data-dir-parent="true"/)
  assert.match(driveRoot.html, /class="aa-dir-item-hint"/)
  assert.doesNotMatch(driveRoot.html, /title="__drives__"/, 'never leak raw internal sentinel in tooltip')
  assert.match(driveRoot.html, /data-dir-drives-btn="true"/, 'Windows directory shows quick drive-switcher button')
  assert.doesNotMatch(driveRoot.html, /<button[^>]*class="aa-dir-ok"[^>]*\bdisabled=""/, 'OK remains enabled at D:\\')

  // 2. At Drives view (`__drives__`): input empty (never `__drives__`), heading + C:\ D:\ E:\ drives shown, mkdir hidden, OK disabled.
  const drivesView = m.inspectDirectoryBrowser({
    listing: {
      path: m.WORKSPACE_DRIVES_ROOT,
      kind: 'drives',
      drivesRoot: m.WORKSPACE_DRIVES_ROOT,
      home: 'C:\\Users\\alice',
      crumbs: [],
      entries: [
        { name: 'C:\\', path: 'C:\\', kind: 'drive' },
        { name: 'D:\\', path: 'D:\\', kind: 'drive' },
        { name: 'E:\\', path: 'E:\\', kind: 'drive' },
      ],
    },
  })
  assert.match(drivesView.html, /class="aa-dir-path-input"[^>]*value=""/, 'drives view must not render raw sentinel in path input')
  assert.doesNotMatch(drivesView.html, /__drives__/)
  assert.match(drivesView.html, /data-dir-drives-heading="true"/)
  assert.doesNotMatch(drivesView.html, /data-dir-parent="true"/, 'drives root has no parent .. row')
  assert.doesNotMatch(drivesView.html, /aa-dir-mkdir-btn/, 'cannot create folder inside drives root')
  assert.doesNotMatch(drivesView.html, /data-dir-drives-btn="true"/, 'drives button hidden while already in drives view')
  assert.match(drivesView.html, /<button[^>]*class="aa-dir-ok"[^>]*\bdisabled=""/, 'OK disabled when no directory is selected in drives view')
  assert.equal(drivesView.options.length, 3)
  assert.equal(drivesView.options.every((o) => o.isDrive), true)
  assert.match(drivesView.html, />C:\\<\/span>/)
  assert.match(drivesView.html, />D:\\<\/span>/)
  assert.match(drivesView.html, />E:\\<\/span>/)

  // 3. Typing a filter (`d`) in drives view narrows down to D:\; typing an absolute path (`D:\Demo_Code\`) re-enables OK.
  const filteredDrives = m.inspectDirectoryBrowser({
    listing: {
      path: m.WORKSPACE_DRIVES_ROOT,
      kind: 'drives',
      drivesRoot: m.WORKSPACE_DRIVES_ROOT,
      crumbs: [],
      entries: [
        { name: 'C:\\', path: 'C:\\', kind: 'drive' },
        { name: 'D:\\', path: 'D:\\', kind: 'drive' },
        { name: 'E:\\', path: 'E:\\', kind: 'drive' },
      ],
    },
    pathInput: 'd',
  })
  assert.equal(filteredDrives.options.length, 1)
  assert.match(filteredDrives.html, />D:\\<\/span>/)

  const typedAbsFromDrives = m.inspectDirectoryBrowser({
    listing: {
      path: m.WORKSPACE_DRIVES_ROOT,
      kind: 'drives',
      drivesRoot: m.WORKSPACE_DRIVES_ROOT,
      crumbs: [],
      entries: [{ name: 'D:\\', path: 'D:\\', kind: 'drive' }],
    },
    pathInput: 'D:\\Demo_Code\\',
  })
  assert.doesNotMatch(typedAbsFromDrives.html, /<button[^>]*class="aa-dir-ok"[^>]*\bdisabled=""/, 'typing a valid directory path enables OK from drives view')

  // 4. Locked project root (`minRootPath: 'D:\\'`) suppresses BOTH `↑ ..` and the Drives switcher button.
  const lockedDriveRoot = m.inspectDirectoryBrowser({
    minRootPath: 'D:\\',
    listing: {
      path: 'D:\\',
      parent: m.WORKSPACE_DRIVES_ROOT,
      drivesRoot: m.WORKSPACE_DRIVES_ROOT,
      crumbs: [{ name: 'D:\\', path: 'D:\\' }],
      entries: [{ name: 'Demo_Code', path: 'D:\\Demo_Code' }],
    },
  })
  assert.doesNotMatch(lockedDriveRoot.html, /data-dir-parent="true"/)
  assert.doesNotMatch(lockedDriveRoot.html, /data-dir-drives-btn="true"/)

  // 5. POSIX root `/` has zero drives UI and keeps macOS/Linux behavior intact.
  const posixRoot = m.inspectDirectoryBrowser({
    listing: {
      path: '/',
      crumbs: [{ name: '/', path: '/' }],
      entries: [{ name: 'Users', path: '/Users' }],
    },
  })
  assert.match(posixRoot.html, /class="aa-dir-path-input"[^>]*value="\/"/)
  assert.doesNotMatch(posixRoot.html, /data-dir-parent="true"/)
  assert.doesNotMatch(posixRoot.html, /data-dir-drives-btn="true"/)
  assert.doesNotMatch(posixRoot.html, /data-dir-drives-heading="true"/)
  assert.doesNotMatch(posixRoot.html, /<button[^>]*class="aa-dir-ok"[^>]*\bdisabled=""/)
})
