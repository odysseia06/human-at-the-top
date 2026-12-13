import {randomUUID} from 'node:crypto'
import {posix} from 'node:path'
import {isolated} from './isolation.js'
import {safeName} from './policy.js'
import {requireThat,windows} from './process.js'
import {container,textFile,witnessRustBuild} from './sandbox.js'

const transportLimit=2*1024*1024
const depInfoLimit=640_000
const depInfoFileLimit=96_000
const unsupportedConfig='Witness only supports Cargo configuration for a relative vendored crates.io source.'
const credentialPath=/(?:^|\/)\.cargo\/credentials(?:\.toml)?(?:\/|$)/i

function checkCargoConfig(dir,files,policy) {
  const configs=new Set()
  for(const file of files.filter(file=>/(?:^|\/)\.cargo\/config(?:\.toml)?$/i.test(file))) {
    const parent=posix.dirname(file)
    requireThat(!configs.has(parent.toLowerCase()),unsupportedConfig)
    configs.add(parent.toLowerCase())
    const sections=new Map()
    let entries
    for(const line of textFile(dir,file,policy).split(/\r?\n/)) {
      if(/^\s*(?:#.*)?$/.test(line))continue
      const section=/^\s*\[source\.([A-Za-z0-9_-]+)\]\s*(?:#.*)?$/.exec(line)
      if(section) {
        requireThat(!sections.has(section[1]),unsupportedConfig)
        entries=new Map()
        sections.set(section[1],entries)
        continue
      }
      const field=/^\s*(replace-with|directory)\s*=\s*(['"])([A-Za-z0-9_./-]+)\2\s*(?:#.*)?$/.exec(line)
      requireThat(field && entries && !entries.has(field[1]),unsupportedConfig)
      entries.set(field[1],field[3])
    }
    if(!sections.size)continue
    const registry=sections.get('crates-io')
    const name=registry?.get('replace-with')
    const vendor=sections.get(name)
    const directory=vendor?.get('directory')
    requireThat(sections.size===2 && registry?.size===1 && vendor?.size===1 && safeName(directory) &&
      files.some(file=>file.startsWith(posix.join(parent,'..',directory)+'/')),unsupportedConfig)
  }
}

export function hasReadableParentCargoConfig(fs,path,cwd) {
  for(let dir=path.dirname(cwd);;dir=path.dirname(dir)) {
    for(const name of ['config','config.toml']) {
      try {
        fs.closeSync(fs.openSync(path.join(dir,'.cargo',name),'r'))
        return true
      } catch(error) {
        if(!['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code))throw error
      }
    }
    if(path.dirname(dir)===dir)return false
  }
}

// Read .d files inside the same sandbox that ran Cargo. The host consumes only
// bounded records, so it does not follow paths created by a build or test.
const windowsCargo=({begin,end})=>String.raw`
const {spawn}=require('node:child_process')
const fs=require('node:fs')
const path=require('node:path')
const [cargo,depInfo,targets,...args]=process.argv.slice(1)
const parentConfig=${hasReadableParentCargoConfig.toString()}
if(parentConfig(fs,path,process.cwd())) {
  console.error('A readable parent Cargo configuration would affect the isolated build.')
  process.exit(125)
}
const encode=bytes=>Buffer.from(bytes).toString('base64')
const entries=dir=>{
  if(!fs.existsSync(dir) || fs.realpathSync.native(dir)!==dir)return []
  return fs.readdirSync(dir,{withFileTypes:true})
}
const folders=dir=>entries(dir).filter(entry=>entry.isDirectory()).map(entry=>path.join(dir,entry.name))
const temp=process.env.HATT_RUST_TEMP
Object.assign(process.env,{TEMP:temp,TMP:temp,HOME:temp,USERPROFILE:temp,APPDATA:temp,LOCALAPPDATA:temp})
delete process.env.HATT_RUST_TEMP
const child=spawn(cargo,args,{stdio:'inherit',windowsHide:true})
child.on('error',error=>console.error(error.message))
child.on('close',code=>{
  if(depInfo==='yes') {
    process.stdout.write('\n${begin}\n')
    const debug=path.join(process.env.CARGO_TARGET_DIR,'debug')
    const registry=process.env.CARGO_HOME.replaceAll('\\','/')+'/registry/'
    let remaining=${depInfoLimit}
    try {
      const build=folders(path.join(debug,'build')).flatMap(folders).map(dir=>path.join(dir,'out'))
      for(const dir of [path.join(debug,'deps'),...build])for(const entry of entries(dir)) {
        if(!entry.isFile() || !entry.name.endsWith('.d'))continue
        const stem=entry.name.slice(0,entry.name.lastIndexOf('-'))
        if(targets!=='*' && !targets.includes(','+stem+','))continue
        const file=path.join(dir,entry.name)
        const info=fs.lstatSync(file)
        if(!info.isFile() || info.nlink!==1 || info.size>Math.min(remaining,${depInfoFileLimit}))continue
        const handle=fs.openSync(file,'r')
        try {
          const bytes=Buffer.alloc(info.size+1)
          if(fs.readSync(handle,bytes)!==info.size)continue
          const content=bytes.subarray(0,info.size)
          if(content.toString().replaceAll('\\','/').includes(registry))continue
          remaining-=info.size
          process.stdout.write(encode(file)+'\t'+encode(content)+'\n')
        } finally {fs.closeSync(handle)}
      }
    } catch(error) {if(error.code!=='ENOENT')console.error(error.message)}
    process.stdout.write('${end}\n')
  }
  process.exitCode=code===null || code<0?125:code
})`

const dockerCargo=({begin,end})=>`export PATH=/usr/local/cargo/bin:/usr/local/bin:/usr/bin:/bin
if [ -r /.cargo/config ] || [ -r /.cargo/config.toml ]; then
  printf '%s\\n' 'A readable parent Cargo configuration would affect the isolated build.' >&2
  exit 125
fi
scratch=$(mktemp -d /witness-rust/build.XXXXXXXX)
cargo_home="$scratch/cargo-home"
mkdir "$cargo_home" "$scratch/temp"
clean() {
  env -i PATH="$PATH" HOME="$scratch/temp" TMPDIR="$scratch/temp" CARGO_HOME="$cargo_home" \\
    CARGO_TARGET_DIR="$scratch/target" CARGO_NET_OFFLINE=true CARGO_TERM_COLOR=never CARGO_INCREMENTAL=0 RUST_BACKTRACE=0 \\
    RUSTUP_HOME="\${RUSTUP_HOME:-/usr/local/rustup}" "$@"
}
if command -v rustup >/dev/null 2>&1; then
  cargo=$(cd "$scratch" && clean rustup which cargo)
  rustc=$(cd "$scratch" && clean rustup which rustc)
  PATH="\${cargo%/*}:/usr/local/bin:/usr/bin:/bin"
else
  cargo=$(command -v cargo)
  rustc=$(command -v rustc)
fi
dep_info=$1
targets=$2
shift 2
status=0
clean RUSTC="$rustc" "$cargo" "$@" || status=$?
if [ "$dep_info" = yes ]; then
  printf '\\n%s\\n' '${begin}'
  debug="$scratch/target/debug"
  remaining=${depInfoLimit}
  for file in "$debug"/deps/*.d "$debug"/build/*/*/out/*.d; do
    name=\${file##*/}
    stem=\${name%-*}
    case "$targets" in '*'|*",$stem,"*) ;; *) continue ;; esac
    [ -f "$file" ] && [ "$(realpath "$file")" = "$file" ] || continue
    size=$(wc -c < "$file")
    [ "$size" -le ${depInfoFileLimit} ] && [ "$size" -le "$remaining" ] || continue
    if grep -Fq "$cargo_home/registry/" "$file"; then continue; fi
    remaining=$((remaining-size))
    printf %s "$file" | base64 | tr -d '\\n'
    printf '\\t'
    head -c "$size" "$file" | base64 | tr -d '\\n'
    printf '\\n'
  done
  printf '%s\\n' '${end}'
fi
exit "$status"`

function withDepInfo(raw,{begin,end}) {
  const delimiter='\n'+begin+'\n'
  const start=raw.lastIndexOf(delimiter)
  const footer=end+'\n'
  if(start===-1 || !raw.endsWith(footer))return null
  const records=raw.slice(start+delimiter.length,-footer.length).split('\n').filter(Boolean)
  const seen=new Set()
  const depInfo=records.map(record=>{
    const match=/^([A-Za-z0-9+/]+={0,2})\t([A-Za-z0-9+/]*={0,2})$/.exec(record)
    requireThat(match,'Cargo returned an invalid dependency file record.')
    const [path,content]=match.slice(1).map(value=>Buffer.from(value,'base64').toString('utf8'))
    requireThat(!seen.has(path) && !/[\0\ufffd]/.test(path+content),'Cargo returned an invalid dependency file record.')
    seen.add(path)
    return {path,content}
  })
  return {stdout:raw.slice(0,start),depInfo}
}

export async function rustCommand({dir,files,policy,signal,seconds=45,runtime,containerName,workspaceManifest},args,{includeDepInfo=false,depTargets=[]}={}) {
  signal?.throwIfAborted()
  requireThat(runtime==='docker' || (runtime==='mxc' && windows),'Select an available offline Witness runtime.')
  requireThat(Number.isFinite(seconds) && seconds>0,'Witness needs a positive runtime budget.')
  requireThat(!files.some(file=>credentialPath.test(file)),'Exclude Cargo credential files from Witness.')
  checkCargoConfig(dir,files,policy)
  const options={signal,seconds,max:transportLimit,captureFailure:true,containerName}
  const separator=args.indexOf('--')
  const cargoArgs=args.slice(0,separator===-1?args.length:separator).includes('--offline')?args:['--offline',...args]
  // Pass crate names as one literal argument. Cargo normalizes hyphens to
  // underscores for rustc, which names each file <crate>-<hash>.d.
  requireThat(depTargets.every(name=>/^[A-Za-z0-9_-]+$/.test(name)),'Unsupported Cargo target name.')
  const names=new Set(depTargets.flatMap(name=>[name,name.replaceAll('-','_')]))
  const command=[includeDepInfo?'yes':'no',names.size?','+[...names].join(',')+',':'*',...cargoArgs]
  const marker='HATT_RUST_DEP_INFO_'+randomUUID()
  const markers={begin:marker+'_BEGIN',end:marker+'_END'}
  try {
    const raw=await (runtime==='mxc'?isolated(dir,process.execPath,command,options,{kind:'rust',write:true,
      rustScript:windowsCargo(markers),rustInputs:{dir,files,policy,args,workspaceManifest}}):
      container(dir,policy,files,['/bin/sh','-ec',dockerCargo(markers),'hatt-rust',...command],{...options,[witnessRustBuild]:true}))
    if(!includeDepInfo)return raw
    const output=withDepInfo(raw,markers)
    requireThat(output,'The isolated Cargo runner did not finish collecting dependency files.')
    return output
  }catch(error) {
    if(includeDepInfo && Number.isInteger(error.exitCode) && error.stdout)
      Object.assign(error,withDepInfo(error.stdout,markers)||{depInfo:[]})
    throw error
  }
}
