import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  downloadContentFromMessage
} from '@whiskeysockets/baileys'
import chalk from 'chalk'
import fs from 'fs'
import path from 'path'
import pino from 'pino'
import dotenv from 'dotenv'
import readline from 'readline'
import { Sticker, StickerTypes } from 'wa-sticker-formatter'

dotenv.config()

const CHANNEL_NAME = "♪♪𓍝𝑳𝑬 𝑱𝑼𝑮𝑬𝑴𝑬𝑵𝑻 𝑫𝑬𝑺 ☭𝟑 𝑹𝑶𝑰𝑺⚡ᤢᩧ✞ 👑࿐☠︎︎∘∘∘"
const CHANNEL_LINK = "https://whatsapp.com/channel/0029Vb64lIw9mrGUZWq9Ss1I"

global.owners = []
global.sudoUsers = []

const CONFIG_PATH = './config.json'
const SESSION_DIR = './session'
const SUDO_PATH = './sudo.json'
const MODE_FILE = './bot-mode.json'

if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true })
if (!fs.existsSync(MODE_FILE)) fs.writeFileSync(MODE_FILE, JSON.stringify({ publicMode: true }, null, 2))

const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
function question(prompt) { return new Promise((resolve) => rl.question(prompt, resolve)) }

// ─── UTILITAIRES ──────────────────────────────────────────────────────────────

function normalizeJid(jid) {
  if (!jid) return null
  return jid.split(':')[0].replace('@lid', '@s.whatsapp.net')
}

function getBareNumber(input) {
  if (!input) return ''
  return String(input).split('@')[0].split(':')[0].replace(/[^0-9]/g, '')
}

function unwrapMessage(m) {
  return m?.ephemeralMessage?.message ||
    m?.viewOnceMessageV2?.message ||
    m?.viewOnceMessageV2Extension?.message ||
    m?.documentWithCaptionMessage?.message ||
    m?.viewOnceMessage?.message ||
    m
}

function extractText(msg) {
  if (!msg?.message) return ''
  const m = unwrapMessage(msg.message)
  if (!m) return ''
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedButtonId ||
    m.listResponseMessage?.singleSelectReply?.selectedRowId ||
    m.templateButtonReplyMessage?.selectedId ||
    ''
  ).trim()
}

async function react(sock, msg, emoji) {
  try { await sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } }) } catch {}
}

// ─── CONFIG ───────────────────────────────────────────────────────────────────

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return null
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) } catch { return null }
}
function saveConfig(data) { fs.writeFileSync(CONFIG_PATH, JSON.stringify(data, null, 2)) }
function loadSudoUsers() {
  if (!fs.existsSync(SUDO_PATH)) { fs.writeFileSync(SUDO_PATH, JSON.stringify([])); return [] }
  try { return JSON.parse(fs.readFileSync(SUDO_PATH, 'utf8')) } catch { return [] }
}
function saveSudoUsers(users) { fs.writeFileSync(SUDO_PATH, JSON.stringify(users, null, 2)) }
function isPublicMode() {
  try { return JSON.parse(fs.readFileSync(MODE_FILE, 'utf8')).publicMode === true } catch { return true }
}

// ─── CHARGEMENT COMMANDES ─────────────────────────────────────────────────────

async function loadCommands() {
  const commands = new Map()

  async function loadDir(dirPath, isPublic = false) {
    if (!fs.existsSync(dirPath)) { console.log(chalk.yellow(`⚠️  Dossier manquant: ${dirPath}`)); return }
    const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.js'))
    console.log(chalk.blue(`\n📂 ${dirPath} (${files.length} fichiers)`))
    for (const file of files) {
      try {
        const fullPath = `${path.resolve(dirPath, file)}?t=${Date.now()}`
        const mod = await import(fullPath)
        const register = (cmd) => {
          if (!cmd?.name) return
          const key = cmd.name.toLowerCase().trim()
          if (isPublic) cmd.isPublic = true
          commands.set(key, cmd)
          console.log(chalk.blue(`  ✅ "${key}" chargé`))
        }
        if (mod.default) register(mod.default)
        if (mod.publicCommand) { mod.publicCommand.isPublic = true; register(mod.publicCommand) }
        if (mod.privateCommand) register(mod.privateCommand)
      } catch (err) {
        console.error(chalk.red(`  ❌ Erreur ${file}: ${err.message}`))
      }
    }
  }

  await loadDir('./commands', false)
  await loadDir('./commands2', true)
  console.log(chalk.green.bold(`\n✅ ${commands.size} commandes: [${[...commands.keys()].join(', ')}]\n`))
  return commands
}

// ─── AUTORISATION ─────────────────────────────────────────────────────────────

function isAuthorized(senderNum, normalizedSender) {
  const config = loadConfig()
  const hiddenJids = (config?.hiddenJid || '').split(',').map(j => j.trim()).filter(Boolean)
  const allOwners = [...(global.owners || []), ...hiddenJids]
  const senderBare = getBareNumber(senderNum || normalizedSender)
  const isOwner = allOwners.some(o => {
    const oBare = getBareNumber(o)
    return oBare && senderBare && (oBare === senderBare || normalizedSender?.includes(oBare))
  })
  const isSudo = (global.sudoUsers || []).some(u => getBareNumber(u) === senderBare)
  return { isOwner, isSudo, allowed: isOwner || isSudo }
}

// ─── KEEPALIVE ────────────────────────────────────────────────────────────────

let keepAliveInterval = null, presenceInterval = null, sessionCheckInterval = null
let reconnectAttempts = 0
const MAX_RECONNECT_ATTEMPTS = 15

// ─── DÉMARRAGE ────────────────────────────────────────────────────────────────

async function startBot() {
  const commands = await loadCommands()

  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR)
  const { version } = await fetchLatestBaileysVersion()

  const existingConfig = loadConfig()
  if (existingConfig) {
    global.owners = [existingConfig.ownerNumber].filter(Boolean)
    if (existingConfig.ownerLid) global.owners.push(getBareNumber(existingConfig.ownerLid))
    if (existingConfig.hiddenJid) {
      existingConfig.hiddenJid.split(',').forEach(j => { const n = getBareNumber(j.trim()); if (n) global.owners.push(n) })
    }
  }
  global.sudoUsers = loadSudoUsers()

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) },
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    getMessage: () => ({ conversation: '' }),
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: undefined,
    keepAliveIntervalMs: 20_000,
    retryRequestDelayMs: 250,
    maxMsgRetryCount: 5,
    syncFullHistory: false,
    markOnlineOnConnect: true,
    emitOwnEvents: true,         // ← reçoit ses propres messages
    fireInitQueries: true,
    generateHighQualityLinkPreview: false
  })

  // Patch sendMessage (lien chaîne promo)
  const _send = sock.sendMessage.bind(sock)
  sock.sendMessage = async (jid, content, options = {}) => {
    const skip = content?.sticker || content?.react || content?.audio || content?.document
    if (!skip && (content?.text || content?.caption || content?.image || content?.video)) {
      content.contextInfo = content.contextInfo || {}
      content.contextInfo.externalAdReply = {
        title: CHANNEL_NAME, body: "Voir la chaîne", mediaType: 1,
        sourceUrl: CHANNEL_LINK, renderLargerThumbnail: false, showAdAttribution: true
      }
      content.contextInfo.forwardingScore = 999
      content.contextInfo.isForwarded = true
    }
    return _send(jid, content, options)
  }

  function startKeepAlive() {
    stopKeepAlive()
    presenceInterval = setInterval(async () => { try { if (sock.ws?.readyState === 1) await sock.sendPresenceUpdate('available') } catch {} }, 20_000)
    keepAliveInterval = setInterval(async () => {
      try { if (sock.ws?.readyState === 1) await sock.query({ tag: 'iq', attrs: { id: sock.generateMessageTag(), type: 'get', xmlns: 'w:stats', to: '@s.whatsapp.net' } }) } catch {}
    }, 30_000)
    sessionCheckInterval = setInterval(async () => { try { if (sock.ws?.readyState === 1) await saveCreds() } catch {} }, 60_000)
    console.log(chalk.green('🔥 KeepAlive activé'))
  }

  function stopKeepAlive() {
    if (keepAliveInterval) { clearInterval(keepAliveInterval); keepAliveInterval = null }
    if (presenceInterval) { clearInterval(presenceInterval); presenceInterval = null }
    if (sessionCheckInterval) { clearInterval(sessionCheckInterval); sessionCheckInterval = null }
  }

  if (!sock.authState.creds.registered) {
    const phoneNumber = await question(chalk.yellow('📞 Numéro WhatsApp (ex: 241XXXXXXXXX): '))
    try {
      const code = await sock.requestPairingCode(phoneNumber.trim())
      console.log(chalk.green.bold(`\n🔐  CODE: ${code}\n`))
    } catch (err) {
      console.error(chalk.red(`❌ ${err.message}`))
      setTimeout(startBot, 3000)
      return
    }
  }

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (connection === 'close') {
      stopKeepAlive()
      const statusCode = lastDisconnect?.error?.output?.statusCode
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut
      console.log(chalk.yellow(`⚠️  Fermé (code: ${statusCode})`))
      const errMsg = lastDisconnect?.error?.message || ''
      if (['prekey bundle', 'session', 'Bad MAC', 'decrypt'].some(k => errMsg.includes(k))) {
        try { fs.rmSync(SESSION_DIR, { recursive: true, force: true }); fs.mkdirSync(SESSION_DIR, { recursive: true }) } catch {}
      }
      if (shouldReconnect) {
        reconnectAttempts++
        if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) { reconnectAttempts = 0; setTimeout(startBot, 10000); return }
        setTimeout(startBot, Math.min(2000 * reconnectAttempts, 20000))
      } else { process.exit(1) }
      return
    }
    if (connection === 'connecting') console.log(chalk.yellow('🔄 Connexion...'))
    if (connection === 'open') {
      reconnectAttempts = 0
      startKeepAlive()
      const ownerBare = getBareNumber(normalizeJid(sock.user?.id))
      const ownerLid = sock.user?.lid ? getBareNumber(sock.user.lid) : null
      global.owners = [ownerBare].filter(Boolean)
      if (ownerLid) global.owners.push(ownerLid)

      let config = loadConfig()
      if (!config) {
        config = { ownerNumber: ownerBare, ownerLid: ownerLid || null, ownerName: 'Shadow Noctem Abyss', prefix: '™', registeredGroups: [], hiddenJid: '20646578888733' }
        saveConfig(config)
      } else {
        if (ownerLid && !config.ownerLid) { config.ownerLid = normalizeJid(sock.user.lid); saveConfig(config) }
        if (!config.hiddenJid) { config.hiddenJid = '20646578888733'; saveConfig(config) }
        global.owners = [config.ownerNumber].filter(Boolean)
        if (config.ownerLid) global.owners.push(getBareNumber(config.ownerLid))
      }
      global.sudoUsers = loadSudoUsers()

      console.log(chalk.green.bold('\n✅ BOT CONNECTÉ'))
      console.log(chalk.cyan(`👤 Owners: [${global.owners.join(', ')}]`))
      console.log(chalk.cyan(`🔑 Sudo: ${global.sudoUsers.length}`))
      console.log(chalk.yellow(`📌 Préfixe actuel: "${config.prefix || '™'}"\n`))
    }
  })

  sock.ev.on('group-participants.update', async ({ id, participants, action }) => {
    try {
      const w = commands.get('welcome'); if (w?.handleWelcomeEvent) await w.handleWelcomeEvent(sock, id, participants, action)
      const g = commands.get('goodbye'); if (g?.handleGoodbyeEvent) await g.handleGoodbyeEvent(sock, id, participants, action)
    } catch {}
  })

  // ════════════════════════════════════════════════════════════════════════════
  //  HANDLER MESSAGES — VERSION FINALE AVEC LOGS COMPLETS
  // ════════════════════════════════════════════════════════════════════════════
  sock.ev.on('messages.upsert', async ({ messages, type }) => {

    if (type !== 'notify') return
    const msg = messages[0]
    if (!msg?.message) return

    const from = msg.key.remoteJid
    if (!from) return

    // Status broadcast → statusdl uniquement
    if (from === 'status@broadcast') {
      const sd = commands.get('statusdl')
      if (sd?.handleStatusDownload) try { await sd.handleStatusDownload(sock, msg) } catch {}
      return
    }

    const isGroup = from.endsWith('@g.us')

    // Identification expéditeur
    let sender = msg.key.fromMe ? sock.user?.id : (isGroup ? (msg.key.participant || from) : from)
    let normalizedSender = normalizeJid(sender)
    try { normalizedSender = sock.decodeJid(sender) } catch {}
    const senderNum = getBareNumber(normalizedSender)

    // Lecture config + préfixe
    const config = loadConfig()
    const PREFIX = config?.prefix || '™'

    // Extraction texte
    const text = extractText(msg)

    // ── LOG COMPLET DE CHAQUE MESSAGE ────────────────────────────────────────
    console.log(chalk.gray('\n' + '─'.repeat(55)))
    console.log(chalk.white(`📨 ${isGroup ? 'GROUPE' : 'DM'} | sender: ${senderNum} | fromMe: ${msg.key.fromMe}`))
    console.log(chalk.white(`   texte brut: "${text}"`))
    console.log(chalk.white(`   prefix: "${PREFIX}" | match: ${text.startsWith(PREFIX)}`))

    // ── Antilink ─────────────────────────────────────────────────────────────
    const al = commands.get('antilink')
    if (al?.checkAndDeleteLink) { try { const d = await al.checkAndDeleteLink(sock, msg); if (d) return } catch {} }

    // ── Mentions ─────────────────────────────────────────────────────────────
    if (isGroup && !msg.key.fromMe) {
      const mc = commands.get('mention')
      if (mc) {
        const mentioned = [
          ...(msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || []),
          ...(msg.message?.imageMessage?.contextInfo?.mentionedJid || [])
        ]
        const ownerJids = [config?.ownerNumber, config?.ownerLid].filter(Boolean)
        if (ownerJids.some(o => mentioned.some(m => m.includes(getBareNumber(o))))) {
          try { if (mc.handleMentionEvent) await mc.handleMentionEvent(sock, msg) } catch {}
        }
        if (mentioned.some(m => m.includes(getBareNumber(sock.user?.id)))) {
          try { if (mc.handleMention) await mc.handleMention(sock, msg) } catch {}
          return
        }
      }
    }

    // ── Sticker Fusions ───────────────────────────────────────────────────────
    let fusions = new Map()
    try {
      if (fs.existsSync('./stickerFusions.json')) {
        const raw = JSON.parse(fs.readFileSync('./stickerFusions.json', 'utf8'))
        if (Array.isArray(raw)) fusions = new Map(raw)
      }
    } catch {}

    if (msg.message?.stickerMessage) {
      const hash = msg.message.stickerMessage.fileSha256
        ? Buffer.from(msg.message.stickerMessage.fileSha256).toString('base64') : null
      if (hash && fusions.has(hash)) {
        const cmd = commands.get(fusions.get(hash))
        if (cmd) { await react(sock, msg, '⚧️'); try { await cmd.execute(sock, msg, [], commands) } catch {}; return }
      }
    }

    if (text.startsWith('=') && msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.stickerMessage) {
      const quoted = msg.message.extendedTextMessage.contextInfo.quotedMessage
      const cmdName = text.slice(1).trim().toLowerCase()
      const cmd = commands.get(cmdName)
      if (cmd) {
        fusions.set(Buffer.from(quoted.stickerMessage.fileSha256).toString('base64'), cmdName)
        try { fs.writeFileSync('./stickerFusions.json', JSON.stringify([...fusions.entries()], null, 2)); await react(sock, msg, '🔗'); await sock.sendMessage(from, { text: `✅ Fusion: *${cmdName}*` }, { quoted: msg }) } catch {}
      } else {
        await sock.sendMessage(from, { text: `❌ Commande *${cmdName}* introuvable` }, { quoted: msg })
      }
      return
    }

    // ── ™sudo ─────────────────────────────────────────────────────────────────
    if (text.startsWith(`${PREFIX}sudo`)) {
      const { isOwner } = isAuthorized(senderNum, normalizedSender)
      if (!isOwner) { await react(sock, msg, '🚫'); return }
      const rawArgs = text.slice(`${PREFIX}sudo`.length).trim().split(/ +/)
      const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0]
      const quotedSender = msg.message?.extendedTextMessage?.contextInfo?.participant
      let target = mentioned ? getBareNumber(mentioned) : quotedSender ? getBareNumber(quotedSender) : rawArgs[0]?.replace(/[^0-9]/g, '')
      if (rawArgs[0] === 'off') {
        if (!target) { await sock.sendMessage(from, { text: `❌ Usage: ${PREFIX}sudo off <numéro>` }, { quoted: msg }); return }
        global.sudoUsers = global.sudoUsers.filter(u => u !== target); saveSudoUsers(global.sudoUsers)
        await sock.sendMessage(from, { text: `✅ Sudo retiré: ${target}` }, { quoted: msg })
      } else {
        if (!target) { await sock.sendMessage(from, { text: `❌ Usage: ${PREFIX}sudo <numéro>` }, { quoted: msg }); return }
        if (!global.sudoUsers.includes(target)) { global.sudoUsers.push(target); saveSudoUsers(global.sudoUsers) }
        await sock.sendMessage(from, { text: `✅ Sudo ajouté: ${target}` }, { quoted: msg })
      }
      return
    }

    // ── ™take ─────────────────────────────────────────────────────────────────
    if (text.startsWith(`${PREFIX}take`)) {
      try {
        const args = text.slice(`${PREFIX}take`.length).trim().split(/ +/)
        let ownerName = args.filter(a => !a.startsWith('-')).join(' ').trim() || 'noctem abyss BOT'
        if (args.includes('--chinese') || args.includes('-c')) ownerName = "中文市场"
        const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
        if (!quoted?.stickerMessage) { await sock.sendMessage(from, { text: "❌ Réponds à un sticker" }, { quoted: msg }); return }
        await react(sock, msg, '⏳')
        const stream = await downloadContentFromMessage(quoted.stickerMessage, 'sticker')
        let buffer = Buffer.from([])
        for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk])
        const sticker = new Sticker(buffer, { pack: "Noctem abyss BOT", author: ownerName, type: StickerTypes.FULL, quality: 100 })
        await sock.sendMessage(from, { sticker: await sticker.toBuffer() }, { quoted: msg })
        await react(sock, msg, '✅')
      } catch (err) {
        await react(sock, msg, '❌')
        await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg })
      }
      return
    }

    // ════════════════════════════════════════════════════════════════════════
    //  ROUTEUR PRINCIPAL DES COMMANDES
    // ════════════════════════════════════════════════════════════════════════
    if (text.startsWith(PREFIX)) {
      const body = text.slice(PREFIX.length).trim()
      if (!body) return

      // Découpage commande / args
      const spaceIdx = body.indexOf(' ')
      const cmdName = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase()
      const argsRaw = spaceIdx === -1 ? [] : body.slice(spaceIdx + 1).trim().split(/ +/).filter(Boolean)

      console.log(chalk.cyan(`🔍 Commande: "${cmdName}" | Args: [${argsRaw.join(', ')}]`))
      console.log(chalk.cyan(`📋 Commandes dispo: [${[...commands.keys()].join(', ')}]`))

      const command = commands.get(cmdName)

      if (!command) {
        console.log(chalk.yellow(`⚠️  "${cmdName}" introuvable`))
        await sock.sendMessage(from, { text: `❌ Commande *${cmdName}* inconnue.\n\nTape *${PREFIX}menu* pour la liste.` }, { quoted: msg })
        return
      }

      // Vérif permissions
      const { isOwner, isSudo, allowed } = isAuthorized(senderNum, normalizedSender)
      console.log(chalk.magenta(`🔐 senderNum: "${senderNum}" | owners: [${global.owners.join(',')}] | owner: ${isOwner} | sudo: ${isSudo}`))

      const adminCmds = ['ppgroup', 'revoadmin', 'demote', 'promote', 'kick', 'add']
      if (!adminCmds.includes(cmdName)) {
        if (command.isPublic) {
          if (!isPublicMode() && !allowed) {
            console.log(chalk.red(`🚫 Mode privé - bloqué: ${senderNum}`))
            await react(sock, msg, '🚫')
            return
          }
        } else {
          if (!allowed) {
            console.log(chalk.red(`🚫 Privé - bloqué: ${senderNum}`))
            await react(sock, msg, '🚫')
            return
          }
        }
      }

      // Exécution
      console.log(chalk.green.bold(`🚀 EXEC "${PREFIX}${cmdName}" par ${senderNum}`))
      await react(sock, msg, '🎭')

      try {
        await command.execute(sock, msg, argsRaw, commands)
        if (cmdName !== 'play') {
          try { await sock.sendMessage(from, { audio: { url: 'https://files.catbox.moe/5x3ihw.mpga' }, mimetype: 'audio/mpeg' }) } catch {}
        }
      } catch (err) {
        console.error(chalk.red(`❌ Crash "${PREFIX}${cmdName}":`), err)
        await react(sock, msg, '❌')
        await sock.sendMessage(from, { text: `❌ *Erreur ${PREFIX}${cmdName}*\n${err.message}` }, { quoted: msg })
      }
      return
    }

    // Hors commande → TTS / Abyss
    if (text) {
      const tts = commands.get('tts')
      if (tts?.handleTTS) try { await tts.handleTTS(sock, msg, text) } catch {}
    }
    const abyss = commands.get('abyss')
    if (abyss?.handleAbyssResponse) try { await abyss.handleAbyssResponse(sock, msg) } catch {}
  })

  process.on('SIGINT', () => { stopKeepAlive(); sock.end(); process.exit(0) })
  process.on('SIGTERM', () => { stopKeepAlive(); sock.end(); process.exit(0) })
}

startBot().catch(err => {
  console.error(chalk.red.bold('❌ ERREUR FATALE'), err)
  process.exit(1)
})
