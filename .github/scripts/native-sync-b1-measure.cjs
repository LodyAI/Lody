const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const [output, label, revision] = process.argv.slice(2)
const archivePattern = {darwin:/\.dmg$/u,win32:/-setup\.exe$/u,linux:/\.AppImage$/u}[process.platform]
const archive = fs.readdirSync(output).find((file) => archivePattern.test(file))
assert.ok(archive,'missing installer')
const outSubdir = {darwin:'mac-arm64',win32:'win-unpacked',linux:'linux-unpacked'}[process.platform]
const unpack = path.join(output,outSubdir)
const product = process.platform === 'darwin' ? path.join(unpack,'Lody OSS.app') : unpack
const execName = {darwin:'Lody OSS',win32:'lody-oss.exe',linux:'lodyOssDesktop'}[process.platform]
const executable = process.platform === 'darwin' ? path.join(product,'Contents','MacOS',execName) : path.join(product,execName)
assert.ok(fs.statSync(executable).isFile(),'missing app executable')
function* files(dir) {
  for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    const location = path.join(dir,entry.name)
    if (entry.isDirectory()) yield* files(location)
    else if (entry.isFile()) yield location
  }
}
let unpackedBytes = 0
let engineBytes = 0
let engineFiles = 0
let hostEntry = false
for (const file of files(product)) {
  const bytes = fs.statSync(file).size
  unpackedBytes += bytes
  const normalized = file.replace(/\\/gu,'/')
  if (/\/loro-repo-engine-[^/]+\/[^/]+\.node$/u.test(normalized)) { engineBytes+=bytes; engineFiles++ }
  if (/\/resources\/cli\/native-repo-host\.js$/u.test(normalized)) hostEntry=true
}
assert.equal(hostEntry,label!=='main','expected packaged native host entry only on B1')
assert.equal(engineFiles,label!=='main'?1:0,'expected exactly one target native engine binary on B1')
console.log(JSON.stringify({label,revision,platform:process.platform,arch:process.arch,archive,compressedBytes:fs.statSync(path.join(output,archive)).size,unpackedBytes,engineBytes,executable}))
