const indicators = document.querySelectorAll('[data-offline-state]')
function status(text) {
  for (const node of indicators) node.textContent = text
}
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  status('Preparing offline files…')
  navigator.serviceWorker
    .register('/sw.js', { updateViaCache: 'none' })
    .then((reg) => {
      function watch(worker) {
        if (!worker) return
        worker.addEventListener('statechange', () => {
          if (worker.state === 'redundant' && !reg.active)
            status('Offline setup incomplete')
        })
      }
      watch(reg.installing)
      reg.addEventListener('updatefound', () => watch(reg.installing))
      return navigator.serviceWorker.ready
    })
    .then(() => status('Available offline'))
    .catch(() => status('Offline setup unavailable'))
}
