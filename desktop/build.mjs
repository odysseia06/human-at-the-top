import { prepareDesktopPackage, requireDesktopPlatform } from './package.mjs'

try {
  requireDesktopPlatform()
  prepareDesktopPackage({ force: true })
} catch (error) {
  console.error(error.message)
  if (error.cause) console.error(error.cause.message)
  process.exitCode = 1
}
