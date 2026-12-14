import { prepareDesktopPackage } from './package.mjs'

try {
  if (process.platform !== 'win32') throw new Error('This packaging target requires Windows.')
  prepareDesktopPackage({ force: true })
} catch (error) {
  console.error(error.message)
  if (error.cause) console.error(error.cause.message)
  process.exitCode = 1
}
