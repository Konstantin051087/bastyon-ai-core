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
  pubKeyHash: 0x37,
  scriptHash: 0x55,
  wif: 0x9e
};

// === RPC НОДЫ ===
const RPC_NODES = [
  { host: '2.pocketnet.app', port: 8899, protocol: 'https', path: '/rpc/' },
  { host: '1.pocketnet.app', port: 8899, protocol: 'https', path: '/rpc/' },
  { host: '3.pocketnet.app', port: 8899, protocol: 'https', path: '/rpc/' }
];
const RPC_TIMEOUT = 15000;

const PC_TX_FEE_SAT = 1;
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
      const url = `${node.protocol}://${node.host}:${node.port}${node.path}`;
      console.log(`[RPC] Calling ${url} -> ${method}`);

      const res = await axios.post(url, {
        method,
        params
      }, {
        timeout: RPC_TIMEOUT,
        validateStatus: () => true, // Не бросать ошибку до чтения тела ответа
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Bastyon-Signer-Bridge)'
        }
      });

      const body = res.data;

      // Если нода вернула ошибку (в теле JSON или HTTP >= 400)
      if (res.status >= 400 || (body && body.error)) {
        const rawMsg = body?.error?.message || (typeof body?.error === 'string' ? body.error : JSON.stringify(body));
        const err = new Error(`RPC [${method}] HTTP ${res.status}: ${rawMsg}`);
        err.code = body?.error?.code || res.status;
        throw err;
      }

      // Прокси *.pocketnet.app возвращает { result: "success", data: ... }
      if (body && body.result === 'success' && body.data !== undefined) {
        return body.data;
      }

      return body ? body.result : null;
    } catch (e) {
      lastErr = e;
      console.error(`[RPC] node ${node.host} error:`, e.message);
      // Если это ошибка самого RPC-метода (не таймаут сети), сразу возвращаем её наверх
      if (e.message.startsWith('RPC [')) throw e;
    }
  }
  throw lastErr || new Error('All RPC nodes failed');
}


// === СЕРИАЛИЗАЦИЯ SHARE (строго как в pocketnet.core Share::GetHash) ===
function serializeShare(exportedShare) {
  const articleversion2 = exportedShare.s && exportedShare.s.v === 'a' && exportedShare.s.version && exportedShare.s.version >= 2;
  const textvalue = articleversion2 ? JSON.stringify(exportedShare.m) : (exportedShare.m || '');
  return (exportedShare.u || '') +
         (exportedShare.c || '') +
         textvalue +
         (exportedShare.t || []).join(',') +
         (exportedShare.i || []).join(',') +
         (exportedShare.txidEdit || '') +
         (exportedShare.txidRepost || '');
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
  const normalizedShare = exportShare(share);
  const serialize = serializeShare(normalizedShare);
  // 1. Двойной SHA-256 (hash256)
  const hashHex = bitcoin.crypto.hash256(Buffer.from(serialize, 'utf8')).toString('hex');
  const optype = getOptype(normalizedShare);
  // 2. Ровно как в эталонной транзакции (6a 05 <optype> 20 <32_bytes_hash>):
  const opreturnData = [Buffer.from(optype, 'utf8'), Buffer.from(hashHex, 'hex')];

  let unspents = null;
  const proxyBase = 'https://' + '2.pocketnet.app' + ':8899';

  const strategies = [
    () => axios.post(`${proxyBase}/rpc/txunspent`, {
      addresses: [address],
      minconf: 1,
      maxconf: 9999999
    }, { timeout: 15000 }),

    () => axios.post(`${proxyBase}/rpc/txunspent`, [
      [address], 1, 9999999
    ], { timeout: 15000 }),

    () => axios.post(`${proxyBase}/rpc/`, {
      method: 'txunspent',
      parameters: [[address], 1, 9999999]
    }, { timeout: 15000 }),

    () => axios.post(`${proxyBase}/rpc/`, {
      method: 'txunspent',
      params: [JSON.stringify([address]), 1, 9999999]
    }, { timeout: 15000 })
  ];

  let lastErr = null;
  for (let i = 0; i < strategies.length; i++) {
    try {
      const r = await strategies[i]();
      const data = r.data?.data ?? r.data?.result ?? r.data;
      if (Array.isArray(data)) {
        unspents = data;
        console.log(`[txunspent] Strategy #${i + 1} succeeded! UTXOs:`, unspents.length);
        break;
      }
    } catch (e) {
      lastErr = e.response?.data ? JSON.stringify(e.response.data) : e.message;
      console.warn(`[txunspent] Strategy #${i + 1} failed:`, lastErr);
    }
  }

  if (!unspents) {
    throw new Error(`All txunspent strategies failed for ${address}: ${lastErr}`);
  }

  if (!unspents.length) {
    throw new Error('No UTXO found — нужен баланс PKOIN на адресе');
  }

  const target = PC_TX_FEE_SAT;
  const sorted = [...unspents].sort((a, b) => {
    const aSat = Number(a.amountSat ?? Math.round(Number(a.amount || 0) * AMOUNT_C));
    const bSat = Number(b.amountSat ?? Math.round(Number(b.amount || 0) * AMOUNT_C));
    return bSat - aSat;
  });
  const inputs = [];
  let totalSat = 0;
  for (const u of sorted) {
    if (!u.txid || u.vout === undefined || !u.scriptPubKey) {
      throw new Error('Некорректный UTXO от RPC-ноды');
    }
    inputs.push(u);
    totalSat += Number(u.amountSat ?? Math.round(Number(u.amount || 0) * AMOUNT_C));
    if (totalSat >= target) break;
  }
  if (totalSat < target) throw new Error('Недостаточно PKOIN для комиссии');

  const txb = new bitcoin.TransactionBuilder(BASTYON_NETWORK);
  inputs.forEach((u) => {
    txb.addInput(u.txid, u.vout, null, Buffer.from(u.scriptPubKey, 'hex'));
  });

  const embed = bitcoin.payments.embed({ data: opreturnData });
  txb.addOutput(embed.output, 0);

  const change = totalSat - PC_TX_FEE_SAT;
  if (change > 546) {
    txb.addOutput(address, change);
  }

  // === ПАТЧ ДЛЯ BASTYON (nTime после nVersion в сериализации И в подписи) ===
  const txTime = Math.floor(Date.now() / 1000);
  const TxProto = bitcoin.Transaction.prototype;
  const origToBuffer = TxProto.__toBuffer;
  const origHashForSignature = TxProto.hashForSignature;

  TxProto.__toBuffer = function (buffer, initialOffset, allowWitness) {
    const baseBuf = origToBuffer.call(this, undefined, 0, allowWitness);
    const timeBuf = Buffer.allocUnsafe(4);
    timeBuf.writeUInt32LE(txTime, 0);

    const fullBuf = Buffer.concat([
      baseBuf.subarray(0, 4),
      timeBuf,
      baseBuf.subarray(4)
    ]);

    if (buffer) {
      fullBuf.copy(buffer, initialOffset || 0);
      return buffer;
    }
    return fullBuf;
  };

  TxProto.hashForSignature = function (inIndex, prevOutScript, hashType) {
    const txTmp = this.clone();
    if (inIndex >= txTmp.ins.length) {
      return Buffer.from('0000000000000000000000000000000000000000000000000000000000000001', 'hex');
    }

    const ourScript = bitcoin.script.compile(
      bitcoin.script.decompile(prevOutScript).filter(x => x !== bitcoin.opcodes.OP_CODESEPARATOR)
    );
    txTmp.ins.forEach((txIn, i) => {
      txIn.script = i === inIndex ? ourScript : Buffer.alloc(0);
    });

    const txBuf = txTmp.__toBuffer(undefined, 0, false);
    const hashTypeBuf = Buffer.allocUnsafe(4);
    hashTypeBuf.writeInt32LE(hashType, 0);

    return bitcoin.crypto.hash256(Buffer.concat([txBuf, hashTypeBuf]));
  };

  let txHex;
  try {
    inputs.forEach((u, i) => txb.sign(i, keyPair));
    const tx = txb.buildIncomplete();
    txHex = tx.toHex();
  } finally {
    TxProto.__toBuffer = origToBuffer;
    TxProto.hashForSignature = origHashForSignature;
  }

  return txHex;
}

// === ЭКСПОРТ SHARE (строго как в pocketnet.gui) ===
function exportShare(share) {
  return {
    c: share.c ? encodeURIComponent(share.c) : '',
    m: share.m ? encodeURIComponent(share.m) : '',
    u: share.u ? encodeURIComponent(share.u) : '',
    t: (share.t || []).map(tag => encodeURIComponent(tag)),
    i: share.i || [],
    s: share.s || { a: ['cm', 'r', 'i', 'u', 'p'], v: 'p', videos: [], image: 'a', f: '0', c: '' },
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

// Вспомогательная функция для парсинга WIF с автоопределением версии сети
function parseBastyonWif(wifString) {
  const cleanWif = wifString.trim();
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let num = 0n;
  for (const char of cleanWif) {
    const idx = ALPHABET.indexOf(char);
    if (idx === -1) throw new Error('Invalid Base58 character in WIF');
    num = num * 58n + BigInt(idx);
  }
  const hex = num.toString(16).padStart(74, '0');
  const firstByte = parseInt(hex.slice(0, 2), 16);

  BASTYON_NETWORK.wif = firstByte;
  return bitcoin.ECPair.fromWIF(cleanWif, BASTYON_NETWORK);
}

function validateAddress(address) {
  const cleanAddress = (address || '').trim();
  if (!cleanAddress.startsWith('P')) {
    throw new Error('Invalid Bastyon address (must start with P)');
  }
  const decoded = bitcoin.address.fromBase58Check(cleanAddress);
  if (decoded.version !== BASTYON_NETWORK.pubKeyHash) {
    throw new Error('Invalid Bastyon address version');
  }
  return cleanAddress;
}

function getAddressFromKeyPair(keyPair) {
  return bitcoin.payments.p2pkh({
    pubkey: keyPair.publicKey,
    network: BASTYON_NETWORK
  }).address;
}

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

    let cleanAddress;
    try {
      cleanAddress = validateAddress(address);
    } catch (e) {
      return res.status(400).json({
        success: false,
        error: e.message
      });
    }

    try {
      const keyPair = parseBastyonWif(wif);
      const derivedAddress = getAddressFromKeyPair(keyPair);
      if (derivedAddress !== cleanAddress) {
        return res.status(400).json({
          success: false,
          error: 'WIF key does not match the Bastyon address'
        });
      }
    } catch (e) {
      return res.status(400).json({
        success: false,
        error: 'Invalid WIF key: ' + e.message
      });
    }

    console.log('[INIT] WIF and address validated:', cleanAddress);
    res.json({
      success: true,
      address: cleanAddress,
      message: 'WIF is valid (stateless mode — no storage needed)'
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Публикация поста (STATELESS — принимает encryptedWif и address из тела)
app.post('/publish-post', async (req, res) => {
  try {
    const { share, encryptionKey, encryptedWif, address } = req.body;
    let cleanAddress;

    console.log('[PUBLISH] Request received:');
    console.log('  - share.c:', (share?.c || '').substring(0, 30));
    console.log('  - encryptionKey length:', encryptionKey?.length || 0);
    console.log('  - encryptedWif length:', encryptedWif?.length || 0);
    console.log('  - address:', (address || '').trim());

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
    try {
      cleanAddress = validateAddress(address);
    } catch (e) {
      return res.status(400).json({ success: false, error: e.message });
    }

    let wif = null;
    let keyPair = null;
    try {
      wif = aesDecrypt(encryptedWif, encryptionKey).trim();
      console.log('[PUBLISH] Decrypted WIF starts with:', wif?.substring(0, 3), 'len:', wif?.length);
      keyPair = parseBastyonWif(wif);
      const derivedAddress = getAddressFromKeyPair(keyPair);
      if (derivedAddress !== cleanAddress) {
        return res.status(403).json({
          success: false,
          error: 'WIF key does not match the Bastyon address'
        });
      }
    } catch (e) {
      console.error('[PUBLISH] WIF decrypt/parse error:', e.message);
      return res.status(403).json({
        success: false,
        error: `Failed to decrypt/parse WIF (len=${wif?.length}, prefix=${wif?.substring(0, 2)}): ${e.message}`
      });
    } finally {
      wif = null;
    }

    console.log('[PUBLISH] Building transaction for address:', cleanAddress);
    const hex = await buildSignedTransaction(share, keyPair, cleanAddress);
    const optstype = getOptype(share);
    const exported = exportShare(share);

    console.log('[PUBLISH] Sending to Bastyon RPC...');
    const proxyBase = 'https://' + '2.pocketnet.app' + ':8899';
    const exportedStr = JSON.stringify(exported);

    const sendStrategies = [
      // 1. Официальный формат прокси Bastyon (/rpc/sendrawtransactionwithmessage) с объектом
      () => axios.post(`${proxyBase}/rpc/sendrawtransactionwithmessage`, {
        hex,
        message: exportedStr,
        type: optstype
      }, { timeout: 20000 }),

      // 2. Вызов /rpc/sendrawtransactionwithmessage с массивом из 3 строк
      () => axios.post(`${proxyBase}/rpc/sendrawtransactionwithmessage`, [
        hex,
        exportedStr,
        String(optstype || 'share')
      ], { timeout: 20000 }),

      // 3. Вызов /rpc/sendrawtransactionwithmessage с 4-м параметром (пустая строка)
      () => axios.post(`${proxyBase}/rpc/sendrawtransactionwithmessage`, [
        hex,
        exportedStr,
        String(optstype || 'share'),
        ''
      ], { timeout: 20000 }),

      // 4. Вызов /rpc/ с parameters (обёртка pocketnet-proxy)
      () => axios.post(`${proxyBase}/rpc/`, {
        method: 'sendrawtransactionwithmessage',
        parameters: [hex, exportedStr, String(optstype || 'share')]
      }, { timeout: 20000 })
    ];

    let txid = null;
    let lastSendErr = null;
    for (let i = 0; i < sendStrategies.length; i++) {
      try {
        const r = await sendStrategies[i]();
        const body = r.data;
        if (body && body.error) {
          throw new Error(JSON.stringify(body.error));
        }
        txid = body?.data ?? body?.result ?? body;
        if (typeof txid === 'string' && txid.length >= 32) {
          console.log(`[PUBLISH] Strategy #${i + 1} succeeded! txid:`, txid);
          break;
        }
      } catch (e) {
        lastSendErr = e.response?.data ? JSON.stringify(e.response.data) : e.message;
        console.warn(`[PUBLISH] Send strategy #${i + 1} failed:`, lastSendErr);
      }
    }

    if (!txid || typeof txid !== 'string') {
      throw new Error(`All sendrawtransactionwithmessage strategies failed: ${lastSendErr}`);
    }

    console.log('[PUBLISH] OK txid:', txid);
    res.json({ success: true, txid, address: cleanAddress });
  } catch (e) {
    console.error('[PUBLISH] ERROR:', e.message, e.code);
    res.status(500).json({ success: false, error: e.message, code: e.code || null });
  }
});

app.get('/test-rpc', async (req, res) => {
  const targets = [
    'https://' + '1.pocketnet.app:8899/rpc/',
    'https://' + '2.pocketnet.app:8899/rpc/',
    'https://' + '3.pocketnet.app:8899/rpc/',
    'https://bastyon.com',
    'http://' + '135.181.196.243:38081/public/',
    'http://' + '65.21.56.203:38081/public/'
  ];

  const results = [];
  for (const url of targets) {
    const start = Date.now();
    try {
      const r = await axios.post(url, { jsonrpc: '2.0', id: 1, method: 'getnodeinfo', params: [] }, {
        timeout: 5000,
        headers: { 'Content-Type': 'application/json' }
      });
      results.push({ url, status: r.status, timeMs: Date.now() - start, ok: true, data: r.data });
    } catch (e) {
      results.push({
        url,
        timeMs: Date.now() - start,
        ok: false,
        code: e.code || null,
        status: e.response?.status || null,
        error: e.message
      });
    }
  }
  res.json({ results });
});

app.get('/inspect-bastyon', async (req, res) => {
  try {
    const proxyBase = 'https://' + '2.pocketnet.app' + ':8899';
    // 1. Берем 1 последний пост из ленты Bastyon
    const feedRes = await axios.post(`${proxyBase}/rpc/gethierarchicalstrip`, [
      0, '', 1, 'ru', [], [], [], [], []
    ], { timeout: 10000 });

    const contents = feedRes.data?.data?.contents || feedRes.data?.result?.contents || [];
    const post = contents.find(c => c.type === 'share' && !c.txidEdit && !c.txidRepost) || contents[0];
    if (!post) return res.json({ error: 'No post found', rawFeed: feedRes.data });

    // 2. Берем сырую транзакцию этого поста из блокчейна
    const txRes = await axios.post(`${proxyBase}/rpc/getrawtransaction`, [
      post.txid, 1
    ], { timeout: 10000 });

    const txData = txRes.data?.data || txRes.data?.result || txRes.data;
    const opRetVout = (txData.vout || []).find(v => v.scriptPubKey?.asm?.startsWith('OP_RETURN'));

    // 3. Проверяем разные варианты расчета хэша на реальном посте
    const rawStr = (post.u || '') + (post.c || '') + (post.m || '') +
      (post.t || []).join(',') + (post.i || []).join(',') +
      (post.txidEdit || '') + (post.txidRepost || '');

    const encStr = (post.u ? encodeURIComponent(post.u) : '') +
      (post.c ? encodeURIComponent(post.c) : '') +
      (post.m ? encodeURIComponent(post.m) : '') +
      (post.t || []).map(encodeURIComponent).join(',') +
      (post.i || []).join(',') +
      (post.txidEdit || '') + (post.txidRepost || '');

    res.json({
      txid: post.txid,
      opRetIndex: opRetVout?.n,
      opRetAsm: opRetVout?.scriptPubKey?.asm,
      opRetHex: opRetVout?.scriptPubKey?.hex,
      hashes: {
        raw_sha256: bitcoin.crypto.sha256(Buffer.from(rawStr, 'utf8')).toString('hex'),
        raw_hash256: bitcoin.crypto.hash256(Buffer.from(rawStr, 'utf8')).toString('hex'),
        enc_sha256: bitcoin.crypto.sha256(Buffer.from(encStr, 'utf8')).toString('hex'),
        enc_hash256: bitcoin.crypto.hash256(Buffer.from(encStr, 'utf8')).toString('hex')
      },
      samplePost: { c: post.c, m: post.m, u: post.u, t: post.t, i: post.i }
    });
  } catch (e) {
    res.status(500).json({ error: e.message, details: e.response?.data || null });
  }
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Bastyon Signer Bridge запущен на http://127.0.0.1:${PORT} (stateless)`);
  console.log(`Ноды: ${RPC_NODES.map(n => `${n.host}:${n.port}`).join(', ')}`);
});
