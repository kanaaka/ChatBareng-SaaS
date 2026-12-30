#!/usr/bin/env node
// pii-guard.cjs — cek cepat data pribadi di repo PUBLIC sebelum commit/push.
//
// Pakai:
//   node scripts/pii-guard.cjs                  # scan CHANGELOG.md + commit terakhir
//   node scripts/pii-guard.cjs --staged         # scan diff yang di-stage
//   node scripts/pii-guard.cjs --range=HEAD~3..HEAD
//   node scripts/pii-guard.cjs --msg "pesan commit"
//
// Exit 1 bila ketemu pola terlarang (nomor HP 08/628, JID, API key, nama tenant
// yang dikenal). Daftar nama tenant sengaja tidak ditulis di file ini (biar tidak
// jadi bocoran!) — pakai env PII_NAMES="tenant1,tenant2" kalau mau tambahan.

const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const args = process.argv.slice(2)

function readFile(p) {
  try { return fs.readFileSync(path.join(ROOT, p), 'utf8') } catch { return '' }
}

function gitLines(range) {
  try {
    return execFileSync('git', ['log', '--format=%H %B', range || '-5'], { cwd: ROOT, encoding: 'utf8' })
  } catch { return '' }
}

const PATTERNS = [
  { name: 'nomor HP (62/08)', re: /(?<!\d)(?:\+?62|0)8\d{7,11}(?!\d)/ },
  { name: 'JID WhatsApp', re: /\d{8,}@(s\.whatsapp\.net|lid|g\.us|newsletter)/ },
  { name: 'API key cbk', re: /\bcbk_live_[A-Za-z0-9]{6,}/ },
  { name: 'waMessageId hex', re: /\b(?:3EB0|3A|4A)[0-9A-F]{10,}\b/ },
]

const extraNames = (process.env.PII_NAMES || '').split(',').map(s => s.trim()).filter(Boolean)
if (extraNames.length) {
  PATTERNS.push({
    name: 'nama tenant (env)',
    re: new RegExp('\\b(' + extraNames.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b'),
  })
}

function scanText(label, text) {
  let hits = 0
  for (const p of PATTERNS) {
    const m = text.match(new RegExp(p.re.source, 'g'))
    if (m) {
      hits += m.length
      const sample = [...new Set(m)].slice(0, 3).join(', ')
      console.log(`  ⚠️  ${label}: ${p.name} ×${m.length} — ${sample.replace(/(\d{4})\d+(\d{3})/, '$1****$2')}`)
    }
  }
  return hits
}

let total = 0
const msgIdx = args.indexOf('--msg')
if (msgIdx >= 0 && args[msgIdx + 1] !== undefined) {
  total += scanText('commit message', args[msgIdx + 1])
} else if (args.includes('--staged')) {
  try {
    const diff = execFileSync('git', ['diff', '--cached', '--unified=0'], { cwd: ROOT, encoding: 'utf8' })
    total += scanText('staged diff', diff.replace(/^[+-](?!\+\+|--)/gm, ''))
  } catch { /* ignore */ }
} else {
  const rangeArg = args.find(a => a.startsWith('--range='))
  total += scanText('CHANGELOG.md', readFile('CHANGELOG.md'))
  total += scanText('README.md', readFile('README.md'))
  total += scanText('commit messages', gitLines(rangeArg ? rangeArg.split('=')[1] : '-5'))
}

if (total > 0) {
  console.log(`\n❌ pii-guard: ${total} pola data pribadi terdeteksi — jangan push sebelum diredaksi.`)
  console.log('   Aturan: CONTRIBUTING.md (masking nomor, nama netral tenant A/B, JID ****@, key ***).')
  process.exit(1)
} else {
  console.log('✅ pii-guard: tidak ada pola data pribadi.')
}
