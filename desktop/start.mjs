import { spawn } from 'node:child_process'
import { prepareDesktopPackage } from './package.mjs'

try {
  if (process.platform !== 'win32') throw new Error('This packaging target requires Windows.')
  const app = prepareDesktopPackage()
  const child = spawn(app, [], { stdio: 'ignore', detached: true })
  child.on('error', error => {
    console.error(error.message)
    process.exitCode = 1
  })
  child.unref()
} catch (error) {
  console.error(error.message)
  if (error.cause) console.error(error.cause.message)
  process.exitCode = 1
}
