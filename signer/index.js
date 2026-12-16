const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');

const app = express();
app.use(express.json({ limit: '5mb' }));

// Render передаёт порт через переменную окружения
const PORT = process.env.PORT || 3000;

// === СЕТЬ BASTYON (Pocketcoin mainnet) ===
const BASTYON_NETWORK = {
  messagePrefix: '\x18Pocketcoin Signed Message:\n',
  bech32: 'pc',
  bip32: { public: 0x0488b21e, private: 0x0488ade4 },
  pubKeyHash: 0x3c,
  scriptHash: 0x55,
  wif: 0x80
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

// === ХРАНИЛИЩЕ (в памяти) ===
const Storage = {
  encryptedWif: null,
  address: null
};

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
    initialized: !!Storage.encryptedWif,
    address: Storage.address,
    timestamp: new Date().toISOString()
  });
});

// Инициализация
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
    
    if (!wif.startsWith('5') && !wif.startsWith('K') && !wif.startsWith('L')) {
      return res.status(400).json({ 
        success: false, 
        error: 'Invalid WIF key (must start with 5, K, or L)' 
      });
    }
    
    Storage.encryptedWif = aesEncrypt(wif, encryptionKey);
    Storage.address = address;
    
    console.log(`[INIT] Initialized for address: ${address}`);
    res.json({ 
      success: true, 
      address, 
      message: 'Signer Bridge initialized (WIF encrypted)' 
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Публикация поста
app.post('/publish-post', async (req, res) => {
  try {
    const { share, encryptionKey } = req.body;

    if (!Storage.encryptedWif) {
      return res.status(400).json({ success: false, error: 'Not initialized. Call /init first.' });
    }
    if (!encryptionKey) {
      return res.status(403).json({ success: false, error: 'encryptionKey required' });
    }
    if (!share) {
      return res.status(400).json({ success: false, error: 'Missing share data' });
    }

    let wif;
    try {
      wif = aesDecrypt(Storage.encryptedWif, encryptionKey);
    } catch (e) {
      return res.status(403).json({ success: false, error: 'Invalid encryption key' });
    }

    const keyPair = bitcoin.ECPair.fromWIF(wif, BASTYON_NETWORK);
    const address = Storage.address;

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
    res.status(500).json({
      success: false,
      error: e.message,
      code: e.code || null
    });
  }
});

// Слушаем на всех интерфейсах (важно для Render)
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Bastyon Signer Bridge запущен на порту ${PORT}`);
  console.log(`Ноды: ${RPC_NODES.map(n => `${n.host}:${n.port}`).join(', ')}`);
});
