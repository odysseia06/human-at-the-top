// Keep the full local suite on by default. Hosted runners lack the Windows MXC launcher.
export const requiresMxc = {
  skip: process.env.HATT_SKIP_MXC === '1' && 'Requires Windows MXC',
}
