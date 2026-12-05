const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const forbidden = /@loro-dev(?:\+|\/)loro-repo-(?:engine|client)|(?:^|\/)shared\/src\/node\/|(?:^|\/)@lody\/shared\/node\//u
function* files(dir) {
  for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    const location = path.join(dir,entry.name)
    if (entry.isDirectory()) yield* files(location)
    else if (entry.isFile()) yield location
  }
}
for (const directory of process.argv.slice(2)) {
  let maps=0,chunks=0,sources=0
  for (const file of files(directory)) {
    assert.ok(!file.endsWith('.node'),'native binding in browser output')
    if (/\.(?:m|c)?js$/u.test(file)) {
      chunks++
      assert.ok(!/@loro-dev\/loro-repo-(?:engine|client)\b|\bnative_repo_host_missing\b|\bspawnDetachedHost\b/u.test(fs.readFileSync(file,'utf8')), 'engine runtime marker in '+path.basename(file))
    }
    if (!/\.(?:m|c)?js\.map$/u.test(file)) continue
    maps++
    for (const source of JSON.parse(fs.readFileSync(file,'utf8')).sources) {
      if (!source) continue
      sources++
      assert.ok(!forbidden.test(source.replace(/\\/gu,'/')), 'native source in browser output: '+source)
    }
  }
  assert.ok(maps>0 && chunks>0 && sources>0, 'no browser JS graph to audit')
  console.log(JSON.stringify({label:path.basename(directory),chunks,maps,sources,violations:0}))
}
