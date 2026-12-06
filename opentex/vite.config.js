import { defineConfig } from 'vite'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { offlineBuild } from './scripts/offline-build.js'

const recipe = createHash('sha256')
for (const file of [
  'src/compiler.js',
  'src/latex-autofix.js',
  'public/engine/bootstrap.js',
  'public/engine/library/catalog.json',
  'public/engine/starter.zip',
  'public/fonts/NotoSerifBengali.ttf',
  'public/fonts/kalpurush.ttf',
  'public/engine/xetexfontlist.txt',
  'public/engine/swiftlatexxetex.js',
  'public/engine/swiftlatexdvipdfm.js',
  'public/engine/swiftlatexxetex.wasm',
  'public/engine/swiftlatexdvipdfm.wasm',
]) {
  recipe.update(readFileSync(file))
}
export default defineConfig({
  base: '/',
  appType: 'spa',
  build: { target: 'esnext' },
  define: { __OPENTEX_ENGINE_VERSION__: JSON.stringify(recipe.digest('hex')) },
  plugins: [offlineBuild()],
})
