const parts = Number(document.body.dataset.pngParts)
const download = document.getElementById('shared-png')
const status = document.getElementById('download-status')
let downloading = false

if (parts > 1) {
  download.addEventListener('click', async event => {
    event.preventDefault()
    if (downloading) return
    downloading = true
    status.hidden = false
    status.dataset.error = 'false'
    const chunks = []
    try {
      for (let part = 0; part < parts; part++) {
        status.textContent = `Downloading PNG… ${Math.floor(part * 100 / parts)}%`
        const response = await fetch(`logo.png?part=${part}`)
        if (!response.ok) throw new Error('The PNG download failed. Try again.')
        chunks.push(await response.arrayBuffer())
      }
      const url = URL.createObjectURL(new Blob(chunks, { type: 'image/png' }))
      const link = document.createElement('a')
      link.href = url
      link.download = 'logo.png'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      status.hidden = true
    } catch (error) {
      status.textContent = error.message
      status.dataset.error = 'true'
    } finally {
      downloading = false
    }
  })
}
