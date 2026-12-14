import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { cpSync, existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createScopePdfjsCssPlugin } from './scripts/pdfjs-css-scope'
// base './' lets the same build load from file:// (Electron) and the Capacitor WebView as well as a web server.
// server.fs.allow: web/src shims re-export ../packages/docs/src (the shared @anywhereai/docs sources, no install step needed), so the dev server may read the platform root.
// alias zod: packages/protocol/src (imported by src/lib/api/protocol.ts) resolves `zod` from web/node_modules even when platform/node_modules is absent.
// proxy: opt-in (AA_HUB_PROXY=http://127.0.0.1:8787) so the browser talks to the hub same-origin in dev (the hub sets no CORS headers). Default: none.
const hub = process.env.AA_HUB_PROXY
const rootDir = fileURLToPath(new URL('.', import.meta.url))
const appVersion = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as { version?: string }
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.1.6'
  } catch {
    return '0.1.6'
  }
})()
const pdfjsRoot = resolve(rootDir, 'node_modules/pdfjs-dist')
const PDFJS_ASSET_DIRS = ['cmaps', 'standard_fonts', 'wasm'] as const

/** Serve PDF.js worker/cmaps/standard_fonts/wasm in dev and copy them into dist/pdfjs/ on build (offline CJK/LaTeX PDFs). */
function pdfjsAssetsPlugin(): Plugin {
  const mimeByExt: Record<string, string> = {
    '.bcmap': 'application/octet-stream',
    '.pfb': 'application/octet-stream',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
    '.mjs': 'text/javascript',
    '.js': 'text/javascript',
  }
  const workerSrc = resolve(pdfjsRoot, 'build/pdf.worker.min.mjs')
  let outDir = resolve(rootDir, 'dist')
  return {
    name: 'anywhereai-pdfjs-assets',
    configResolved(cfg) {
      outDir = resolve(cfg.root, cfg.build.outDir)
    },
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const cleanUrl = (req.url ?? '').split('?')[0] ?? ''
        const cleanPath = cleanUrl.replace(/^\/+/, '')
        if (cleanPath === 'pdf.worker.min.mjs' && existsSync(workerSrc)) {
          res.setHeader('Content-Type', 'text/javascript')
          res.end(readFileSync(workerSrc))
          return
        }
        const segments = cleanPath.split('/')
        const top = segments[0]
        if (!top || !(PDFJS_ASSET_DIRS as readonly string[]).includes(top)) return next()
        const srcRoot = resolve(pdfjsRoot, top)
        const target = resolve(srcRoot, ...segments.slice(1))
        if (!target.startsWith(srcRoot + '/') || !existsSync(target) || !statSync(target).isFile()) return next()
        res.setHeader('Content-Type', mimeByExt[extname(target).toLowerCase()] ?? 'application/octet-stream')
        res.end(readFileSync(target))
      })
    },
    closeBundle() {
      if (existsSync(workerSrc)) {
        cpSync(workerSrc, join(outDir, 'pdfjs', 'pdf.worker.min.mjs'), { force: true })
      }
      for (const dir of PDFJS_ASSET_DIRS) {
        const src = join(pdfjsRoot, dir)
        if (!existsSync(src)) continue
        cpSync(src, join(outDir, 'pdfjs', dir), { recursive: true, force: true })
      }
    },
  }
}

/**
 * Keeps full TypeScript source maps for AnywhereAI's own source files (`src/`, `packages/`)
 * while dropping pure third-party `node_modules` `.map` files and stripping `node_modules`
 * `sourcesContent` so DevTools gets readable stack traces without bloating hot-update bundles.
 */
function appOnlySourcemapPlugin(): Plugin {
  const isThirdPartySource = (src: string) =>
    !src || src.includes('node_modules/') || src.includes('node_modules\\') || src.startsWith('\0')
  return {
    name: 'anywhereai-app-only-sourcemap',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const [fileName, item] of Object.entries(bundle)) {
        if (item.type !== 'chunk' || !item.map) continue
        const map = item.map as {
          sources?: string[]
          sourcesContent?: Array<string | null>
          x_google_ignoreList?: number[]
        }
        const sources = Array.isArray(map.sources) ? map.sources : []
        const hasAppSource = sources.some((s) => !isThirdPartySource(s))
        const mapFileName = `${fileName}.map`
        if (!hasAppSource) {
          item.map = null
          delete bundle[mapFileName]
          item.code = item.code.replace(/\n?\/\/# sourceMappingURL=[^\n]+\s*$/, '\n')
          continue
        }
        const ignoreList: number[] = []
        if (Array.isArray(map.sourcesContent)) {
          for (let i = 0; i < sources.length; i++) {
            if (isThirdPartySource(sources[i] ?? '')) {
              map.sourcesContent[i] = null
              ignoreList.push(i)
            }
          }
          if (ignoreList.length > 0) map.x_google_ignoreList = ignoreList
          const mapAsset = bundle[mapFileName]
          if (mapAsset && mapAsset.type === 'asset') {
            mapAsset.source = JSON.stringify(map)
          }
        }
      }
    },
  }
}

export default defineConfig({
  base: './',
  define: {
    __AA_APP_VERSION__: JSON.stringify(appVersion),
  },
  plugins: [react(), pdfjsAssetsPlugin(), appOnlySourcemapPlugin()],
  css: { postcss: { plugins: [createScopePdfjsCssPlugin()] } },
  resolve: { alias: { zod: fileURLToPath(new URL('./node_modules/zod', import.meta.url)) } },
  build: {
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // The lazily loaded English dictionary (src/lib/i18n.tsx) ships as one chunk instead of one per file.
          if (id.includes('/src/i18n/en/')) return 'i18n-en'
          if (!id.includes('node_modules')) return undefined
          if (id.includes('/react-dom/') || id.includes('/react/') || id.includes('/scheduler/')) return 'vendor-react'
          if (id.includes('/lucide-react/')) return 'vendor-icons'
          if (id.includes('/zod/')) return 'vendor-zod'
          if (id.includes('/pdfjs-dist/')) return 'vendor-pdfjs'
          if (id.includes('/@xterm/') || id.includes('/xterm/')) return 'vendor-terminal'
          return undefined
        },
      },
    },
  },
  server: { port: 5180, fs: { allow: ['..'] }, ...(hub ? { proxy: { '/api': { target: hub, changeOrigin: false }, '/healthz': { target: hub } } } : {}) },
})
