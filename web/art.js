import {turkishNames} from './names.js'

// The crew sheet has four rows of six portraits.
export function face(name) {
  const index = turkishNames.indexOf(name?.split(' ')[0])%24
  if (index < 0) return ''
  return `<i class="portrait col${index%6} row${Math.floor(index/6)}" aria-hidden="true"><img src="/ferry/crew.png" alt="" draggable="false"></i>`
}
