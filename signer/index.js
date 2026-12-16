const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.SIGNER_PORT || 3000;

// === СЕТЬ BASTYON ===
const BASTYON_NETWORK = {
  messagePrefix: '\x18Pocketcoin Signed Message:\n',
  bech32: 'pc',
  bip32: { public: 0x0488b21e, private: 0x0488ade4 },
  pubKeyHash: 0x3c,
  scriptHash: 0x55,
  wif: 0x9e
};

// === RPC НОДЫ ===
const RPC_NODES = [
  { host: '135.181.196.243', port: 38081 },
  { host: '65.21.56.203', port: 38081 },
  { host: '51.174.99.18', port: 38081 }
];
const RPC_PATH = '/public/';
const RPC_TIMEOUT = 45000;

const PC_TX_FEE = 1 / 100000000;
const AMOUNT_C = 100000000;

// === AES ШИФРОВАНИЕ ===
const AES_IV = Buffer.from([19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34]);

function deriveAesKey(key) {
  if (key && key.length >= 128) return Buffer.from(key, 'hex');
  return crypto.pbkdf2Sync(key || '', 'helper', 1, 32, 'sha512');
}

function aesEncrypt(str, key) {
  const cipher = crypto.createCipheriv('aes-256-cbc', deriveAesKey(key), AES_IV);
  let enc = cipher.update(str, 'utf8', 'hex');
  enc += cipher.final('hex');
  return enc;
}

function aesDecrypt(str, key) {
  const decipher = crypto.createDecipheriv('aes-256-cbc', deriveAesKey(key), AES_IV);
  let dec = decipher.update(str, 'hex', 'utf8');
  dec += decipher.final('utf8');
  return dec;
}

// === RPC КЛИЕНТ ===
async function rpcCall(method, params = []) {
  let lastErr = null;
  for (const node of RPC_NODES) {
    try {
      const url = `http://${node.host}:${node.port}${RPC_PATH}`;
      const res = await axios.post(url, {
        jsonrpc: '2.0', id: Date.now(), method, params
      }, { timeout: RPC_TIMEOUT, headers: { 'Content-Type': 'application/json' } });

      const data = res.data;
      if (data && data.error) {
        const err = new Error(data.error.message || JSON.stringify(data.error));
        err.code = data.error.code;
        throw err;
      }
      return data ? data.result : null;
    } catch (e) {
      lastErr = e;
      console.error(`[RPC] node ${node.host} error:`, e.message);
      if (e.code) throw e;
    }
  }
  throw lastErr || new Error('All RPC nodes failed');
}

// === СЕРИАЛИЗАЦИЯ SHARE ===
function serializeShare(share) {
  const articleversion2 = share.s && share.s.v === 'a' && share.s.version && share.s.version >= 2;
  const textvalue = articleversion2 ? JSON.stringify(share.m) : (share.m || '');
  return (share.u || '') +
         (share.c || '') +
         textvalue +
         (share.t || []).join(',') +
         (share.i || []).join(',') +
         (share.txidEdit || '') +
         (share.txidRepost || '');
}

// === optype / optstype ===
function getOptype(share) {
  if (share.u && share.u.includes('peertube')) {
    const ch = share.u.replace('peertube://', '').split('/');
    if (ch[ch.length - 1] === 'audio') return 'audio';
    return 'video';
  }
  if (share.s && share.s.v === 'a') {
    if (share.s.version && share.s.version >= 2) return 'article';
  }
  return 'share';
}

// === СБОРКА ТРАНЗАКЦИИ ===
async function buildSignedTransaction(share, keyPair, address) {
  const serialize = serializeShare(share);
  const hashHex = bitcoin.crypto.hash256(Buffer.from(serialize, 'utf8')).toString('hex');
  const optype = getOptype(share);
  const opreturnData = [Buffer.from(optype, 'utf8'), Buffer.from(hashHex, 'utf8')];

  const unspents = await rpcCall('txunspent', [[address], 1, 9999999]);
  if (!unspents || !unspents.length) throw new Error('No UTXO found — нужен баланс PKOIN на адресе');

  const target = PC_TX_FEE;
  const sorted = [...unspents].sort((a, b) => b.amount - a.amount);
  const inputs = [];
  let total = 0;
  for (const u of sorted) {
    inputs.push(u);
    total += u.amount;
    if (total >= target) break;
  }
  if (total < target) throw new Error('Недостаточно PKOIN для комиссии');

  const txb = new bitcoin.TransactionBuilder(BASTYON_NETWORK);
  inputs.forEach((u, i) => {
    txb.addInput(u.txid, u.vout, null, Buffer.from(u.scriptPubKey, 'hex'));
  });

  const embed = bitcoin.payments.embed({ data: opreturnData });
  txb.addOutput(embed.output, 0);

  const change = Math.floor((total - PC_TX_FEE) * AMOUNT_C);
  if (change > 546) {
    txb.addOutput(address, change);
  }

  inputs.forEach((u, i) => txb.sign(i, keyPair));

  const tx = txb.build();
  return tx.toHex();
}

// === ЭКСПОРТ SHARE ===
function exportShare(share) {
  return {
    c: share.c || '',
    m: share.m || '',
    u: share.u || '',
    p: share.p || {},
    t: share.t || [],
    i: share.i || [],
    s: share.s || { a: ['cm','r','i','u','p'], v: 'p', videos: [], image: 'a', f: '0', c: '' },
    l: share.l || 'ru',
    txidEdit: share.txidEdit || '',
    txidRepost: share.txidRepost || ''
  };
}

// === ЭНДПОИНТЫ ===

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'bastyon-signer-bridge',
    mode: 'stateless',
    timestamp: new Date().toISOString()
  });
});

// Инициализация (опционально, для проверки валидности ключей)
app.post('/init', (req, res) => {
  try {
    const { wif, address, encryptionKey } = req.body;
    
    if (!wif || !address || !encryptionKey) {
      return res.status(400).json({ 
        success: false, 
        error: 'Missing wif, address, or encryptionKey' 
      });
    }
    
    if (!address.startsWith('P')) {
      return res.status(400).json({ 
        success: false, 
        error: 'Invalid Bastyon address (must start with P)' 
      });
    }
    
    // Проверяем, что WIF валиден
    try {
      wif = aesDecrypt(encryptedWif, encryptionKey).trim();

      if (!wif.startsWith('5') && !wif.startsWith('K') && !wif.startsWith('L')) {
        return res.status(403).json({
          success: false,
          error: `Decrypted WIF is invalid (starts with "${wif.substring(0, 3)}"). Check encryptionKey.`
        });
      }

      // Автоматически определяем первый байт (network version) из Base58 WIF
      const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
      let num = 0n;
      for (const char of wif) {
        const idx = ALPHABET.indexOf(char);
        if (idx === -1) throw new Error('Invalid Base58 character in WIF');
        num = num * 58n + BigInt(idx);
      }
      const hex = num.toString(16).padStart(74, '0'); // 37 байт (1 версия + 32 ключ + 4 чексумма) или 38 байт
      const firstByte = parseInt(hex.slice(0, 2), 16);

      // Подставляем реальный байт версии из вашего ключа
      const dynamicNetwork = { ...BASTYON_NETWORK, wif: firstByte };
      keyPair = bitcoin.ECPair.fromWIF(wif, dynamicNetwork);

    } catch (e) {
      console.error('[PUBLISH] WIF decrypt/parse error:', e.message);
      return res.status(403).json({
        success: false,
        error: `Failed to decrypt/parse WIF (len=${wif?.length}, prefix=${wif?.substring(0, 2)}): ${e.message}`
      });
    } finally {
      wif = null;
    }


// Публикация поста (STATELESS — принимает encryptedWif и address из тела)
app.post('/publish-post', async (req, res) => {
  try {
    const { share, encryptionKey, encryptedWif, address } = req.body;

    // === Диагностика ===
    console.log('[PUBLISH] Request received:');
    console.log('  - share.c:', (share?.c || '').substring(0, 30));
    console.log('  - encryptionKey length:', encryptionKey?.length || 0);
    console.log('  - encryptedWif length:', encryptedWif?.length || 0);
    console.log('  - address:', address);
    
    if (!share) {
      return res.status(400).json({ success: false, error: 'Missing share data' });
    }
    if (!encryptionKey) {
      return res.status(400).json({ success: false, error: 'Missing encryptionKey' });
    }
    if (!encryptedWif) {
      return res.status(400).json({ success: false, error: 'Missing encryptedWif' });
    }
    if (!address) {
      return res.status(400).json({ success: false, error: 'Missing address' });
    }
    if (!address.startsWith('P')) {
      return res.status(400).json({ success: false, error: 'Invalid address (must start with P)' });
    }

    let wif = null;
    let keyPair = null;
    try {
      wif = aesDecrypt(encryptedWif, encryptionKey);
      
      // Диагностика: показываем первые 3 символа расшифрованного WIF
      console.log('[PUBLISH] Decrypted WIF starts with:', wif?.substring(0, 3));
      console.log('[PUBLISH] Decrypted WIF length:', wif?.length);
      
      // Проверяем, что WIF валиден
      if (!wif.startsWith('5') && !wif.startsWith('K') && !wif.startsWith('L')) {
        console.error('[PUBLISH] Invalid WIF prefix:', wif?.substring(0, 10));
        return res.status(403).json({ 
          success: false, 
          error: 'Decrypted WIF is invalid (does not start with 5, K, or L). Check encryptionKey in plugin settings.' 
        });
      }
      
      keyPair = bitcoin.ECPair.fromWIF(wif, BASTYON_NETWORK);
    } catch (e) {
      console.error('[PUBLISH] WIF decrypt/parse error:', e.message);
      return res.status(403).json({ 
        success: false, 
        error: 'Failed to decrypt/parse WIF: ' + e.message 
      });
    } finally {
      wif = null;
    }

    console.log('[PUBLISH] Building transaction for address:', address);
    const hex = await buildSignedTransaction(share, keyPair, address);
    const optstype = getOptype(share);
    const exported = exportShare(share);

    console.log('[PUBLISH] Sending to Bastyon RPC...');
    const txid = await rpcCall('sendrawtransactionwithmessage', [hex, exported, optstype]);

    console.log('[PUBLISH] OK txid:', txid);
    res.json({ success: true, txid, address });
  } catch (e) {
    console.error('[PUBLISH] ERROR:', e.message, e.code);
    res.status(500).json({ success: false, error: e.message, code: e.code || null });
  }
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Bastyon Signer Bridge запущен на http://127.0.0.1:${PORT} (stateless)`);
  console.log(`Ноды: ${RPC_NODES.map(n => `${n.host}:${n.port}`).join(', ')}`);
});
