# OpenTeX offline

With Node.js 18 or newer installed, extract the entire ZIP and on macOS double-click **Open OpenTeX.command**. With Node.js 18 or newer on Windows, macOS or Linux, run `node scripts/start-offline.mjs --open` from the extracted directory. The ready-built app needs no npm install, build step, or internet access. Keep the terminal open while the local server is in use.

Open http://127.0.0.1:5187/ in your usual browser. Projects belong to that browser profile and address. The dashboard shows **Available offline** once the browser has cached the editor, compiler, PDF renderer, fonts, and package library. The launcher also works on a fresh browser profile with the internet disconnected.

**Recompile** reuses the last successful PDF for identical inputs. Choose **Recompile from scratch** to force a new run, including for documents that depend on the current time or random values. Editing source, changing the main file or compiler settings, or replacing an image triggers a rebuild.

The library includes the Focal TeX Live LaTeX base, recommended and extra collections, XeTeX, pictures, science, publishers, humanities, common bibliography styles, Latin Modern, and additional language files. The bundled compiler supports XeLaTeX and BibTeX. Supply any additional compatible styles, classes, or font files as project assets. Google sign-in and Drive synchronization require a connection. Export project ZIPs to back up your work.
