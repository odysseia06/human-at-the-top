// Keep the full local suite on by default. Hosted runners lack the local sandbox.
export const requiresMxc = {
  skip: process.env.HATT_SKIP_MXC === '1' && 'Requires the local sandbox',
}
