// Gives a helper process the `process.parentPort` Electron's utility processes
// have, ports included. Main's end is `utilityProcess` in electron-main.ts.
import { EventEmitter } from 'node:events'

/** Ports main handed over, by id. */
const ports = new Map()

function adopt(id) {
  let waiting = []
  const port = Object.assign(new EventEmitter(), {
    postMessage: data => { if (ports.has(id)) process.send?.({ port: id, data }) },
    start() {
      const held = waiting ?? []
      waiting = null
      for (const data of held) port.emit('message', { data, ports: [] })
    },
    close() { if (ports.delete(id)) process.send?.({ closed: id }) },
    receive: data => waiting ? waiting.push(data) : port.emit('message', { data, ports: [] }),
  })
  ports.set(id, port)
  return port
}

process.parentPort = Object.assign(new EventEmitter(), {
  postMessage: message => process.send?.({ message }),
  start() {},
})
process.on('message', from => {
  if ('message' in from) process.parentPort.emit('message', { data: from.message, ports: from.ports.map(adopt) })
  else if ('port' in from) ports.get(from.port)?.receive(from.data)
  else {
    const port = ports.get(from.closed)
    ports.delete(from.closed)
    port?.emit('close')
  }
})
process.on('disconnect', () => process.exit(0))
