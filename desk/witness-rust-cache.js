// Seed the isolated Cargo home from a captured lockfile. Never expose the
// host's Cargo directory, config, unpacked sources, Git cache or credentials.
import {createHash} from 'node:crypto'
import {mkdir,open,realpath,writeFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import path,{posix} from 'node:path'
import {requireThat} from './process.js'
import {safeName} from './policy.js'
import {textFile} from './sandbox.js'

const registry='index.crates.io-1949cf8c6b5b557f'
const config='{"dl":"https://static.crates.io/crates","api":"https://crates.io"}'
const maxBytes=256*2**20
const publicCrate=/^\[\[package\]\]\nname = "([A-Za-z0-9_-]{1,64})"\nversion = "(\d+\.\d+\.\d+[-+.a-zA-Z0-9]*)"\nsource = "registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index"\nchecksum = "([a-f0-9]{64})"$/gm

function indexPath(name) {
  const key=name.toLowerCase()
  const prefix=key.length<=2?String(key.length):key.length===3?'3/'+key[0]:key.slice(0,2)+'/'+key.slice(2,4)
  return 'index/'+registry+'/.cache/'+prefix+'/'+key
}

async function cachedBytes(file,signal) {
  // Missing, linked, aliased or oversized entries stay unavailable to Cargo.
  let handle
  try {
    if(await realpath(file)!==file)return
    handle=await open(file,'r')
    const info=await handle.stat()
    if(!info.isFile() || info.nlink!==1 || info.size>32*2**20)return
    return await handle.readFile({signal})
  } catch(error) {
    if(!['ENOENT','ENOTDIR','EACCES','EPERM','ELOOP'].includes(error.code))throw error
  } finally {await handle?.close()}
}

// Cargo's offline errors for a crate the isolated home lacks. Read only Cargo's
// own blocks: an error line and its indented "Caused by" chain. A test that
// prints the same words is not a missing crate.
const cargoError=/^error: [^\r\n]*(?:\r?\n(?:Caused by:|[ \t][^\r\n]*|))*/gm
const missingCrate=/no matching package named [^\r\n]+ found|attempting to make an HTTP request, but --offline was specified|can't checkout from [^\r\n]+: you are in the offline mode/i
const offlineFetch=/(?:failed to download|unable to update) [^\r\n]+[\s\S]*offline/i
export const missingDependency=message=>[...String(message).matchAll(cargoError)].some(([block])=>missingCrate.test(block) || offlineFetch.test(block))

// Witness passes the one workspace manifest it runs. A command profile passes
// every captured workspace root, since a repository can hold several.
export async function seedRustCache({dir,files,workspaceManifest,manifests=[workspaceManifest],policy,cargoHome,signal},
  host=process.env.CARGO_HOME || path.join(homedir(),'.cargo')) {
  // Cargo ignores stale member lockfiles when building a workspace.
  const locks=manifests.filter(manifest=>manifest && files.includes(manifest))
    .map(manifest=>posix.join(posix.dirname(manifest),'Cargo.lock')).filter(lock=>files.includes(lock))
  if(!locks.length || !path.isAbsolute(host))return
  const sources=locks.map(lock=>textFile(dir,lock,policy).replaceAll('\r\n','\n'))
  try {host=await realpath(host)}
  catch(error) {
    if(['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code))return
    throw error
  }
  const destination=path.join(cargoHome,'registry')
  const seen=new Set()
  let bytes=0
  async function copy(relative,checksum) {
    signal?.throwIfAborted()
    if(!safeName(relative) || seen.has(relative))return
    seen.add(relative)
    const data=await cachedBytes(path.join(host,'registry',relative),signal)
    if(!data || (checksum && createHash('sha256').update(data).digest('hex')!==checksum))return
    bytes+=data.length
    requireThat(bytes<=maxBytes,'The locked Cargo cache exceeds 256 MiB. Use a prepared offline image.')
    const target=path.join(destination,relative)
    await mkdir(path.dirname(target),{recursive:true})
    await writeFile(target,data,{flag:'wx',signal})
  }
  let initialized=false
  for(const source of sources)for(const [,name,version,checksum] of source.matchAll(publicCrate)) {
    if(version.length>128 || !safeName(name))continue
    if(!initialized) {
      await mkdir(path.join(destination,'index',registry),{recursive:true})
      await writeFile(path.join(destination,'index',registry,'config.json'),config,{flag:'wx',signal})
      initialized=true
    }
    await copy(indexPath(name))
    await copy('cache/'+registry+'/'+name+'-'+version+'.crate',checksum)
  }
}
