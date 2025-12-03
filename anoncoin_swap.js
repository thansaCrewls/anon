#!/usr/bin/env node
/**
 * Solana Auto-Buy Bot - Optimized Node.js Version (ES Module)
 * Modified: Only buy coins with 30k+ followers
 * Requires: npm install @solana/web3.js node-fetch bs58
 */

// Suppress deprecation warnings
process.noDeprecation = true;

import { Connection, Keypair, VersionedTransaction, PublicKey } from '@solana/web3.js';
import fetch from 'node-fetch';
import bs58 from 'bs58';
import fs from 'fs';
import readline from 'readline';

class SolanaAutoBuyBot {
  constructor() {
    this.connection = new Connection('https://api.mainnet-beta.solana.com', 'confirmed');
    this.wallet = null;
    this.minFollowers = 10000; // Minimum 30k followers
    this.trustedProfiles = ['Solana', 'Anoncoin', 'Magic Eden', 'Jupiter']; // Trusted profiles - edit sesuai kebutuhan
    this.buyAmount = 0;
    this.boughtCoins = new Set();
    this.transactionHistory = [];
    this.autoSellDelay = 5000; // Delay 5 detik sebelum jual (ms)
    this.sellQueue = []; // Queue untuk coins yang akan dijual
    this.logFile = 'output.txt';
    this.lastCheckTime = 0;
    this.minCheckInterval = 50; // 50ms - lebih cepat detect coin baru
    this.lastCoinId = null; // Track coin terakhir untuk deteksi perubahan
    
    this.log('=== SOLANA AUTO-BUY STARTED ===', 'STARTUP');
  }
  
  log(message, level = 'INFO') {
    const timestamp = new Date().toLocaleString();
    const logEntry = `[${timestamp}] [${level}] ${message}`;
    console.log(logEntry);
    
    try {
      fs.appendFileSync(this.logFile, logEntry + '\n');
    } catch (e) {}
  }
  
  loadPrivateKey() {
    try {
      const keyData = fs.readFileSync('privatekeys.txt', 'utf8').trim();
      const secret = bs58.decode(keyData);
      this.wallet = Keypair.fromSecretKey(secret);
      this.log('Private key loaded from privatekeys.txt', 'WALLET');
      console.log(`✅ Wallet: ${this.wallet.publicKey.toString().slice(0, 20)}...`);
      return true;
    } catch (error) {
      console.log('❌ Error loading private key from privatekeys.txt');
      this.log(`Keypair load error: ${error.message}`, 'ERROR');
      return false;
    }
  }
  
  parseFollowers(tag) {
    const str = String(tag).toLowerCase().replace(/\+/g, '').replace(/k/g, '000').replace(/m/g, '000000');
    return parseFloat(str) || 0;
  }
  
  async getBuyAmount() {
    console.log('\n' + '='.repeat(90));
    console.log('💸 SET BUY AMOUNT');
    console.log('='.repeat(90));
    
    const input = await this.question('\nBerapa SOL per coin? (0 = disable): ');
    const amount = parseFloat(input);
    
    if (amount === 0) {
      console.log('✅ Auto-buy disabled');
    } else {
      console.log(`✅ Buy amount: ${amount} SOL per coin`);
      console.log(`✅ Minimum followers: ${(this.minFollowers / 1000).toFixed(0)}k+`);
    }
    
    return amount;
  }
  
  question(query) {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });
    
    return new Promise((resolve) => {
      rl.question(query, (answer) => {
        rl.close();
        resolve(answer);
      });
    });
  }
  
  async getJupiterQuote(inputMint, outputMint, amount, wallet) {
    try {
      this.log('Requesting Jupiter Ultra API...', 'SWAP');
      
      const url = new URL('https://ultra-api.jup.ag/order');
      url.searchParams.append('inputMint', inputMint);
      url.searchParams.append('outputMint', outputMint);
      url.searchParams.append('amount', amount);
      url.searchParams.append('taker', wallet);
      url.searchParams.append('swapMode', 'ExactIn');
      
      const response = await fetch(url.toString());
      
      if (response.status !== 200) {
        this.log(`Quote failed: ${response.status}`, 'SWAP_ERROR');
        return { success: false };
      }
      
      const data = await response.json();
      
      if (data.error || data.errorMessage) {
        this.log(`API Error: ${data.error || data.errorMessage}`, 'SWAP_ERROR');
        return { success: false };
      }
      
      const outAmount = data.outAmount || 0;
      const priceImpact = parseFloat(data.priceImpactPct) || 0;
      const transaction = data.transaction || '';
      
      if (!outAmount || !transaction) {
        this.log('Missing quote data', 'SWAP_ERROR');
        return { success: false };
      }
      
      this.log(`Quote OK: ${outAmount}`, 'SWAP');
      
      return {
        success: true,
        outAmount: parseFloat(outAmount) / 1e6,
        priceImpact: parseFloat(priceImpact),
        swapTransaction: transaction,
        orderData: data
      };
      
    } catch (error) {
      this.log(`Quote error: ${error.message}`, 'SWAP_ERROR');
      return { success: false };
    }
  }
  
  async signAndExecuteTransaction(txBase64, orderData) {
    try {
      this.log('Signing transaction...', 'BUY');
      
      const txBuffer = Buffer.from(txBase64, 'base64');
      const transaction = VersionedTransaction.deserialize(txBuffer);
      
      this.log('Deserialized transaction', 'BUY');
      
      transaction.sign([this.wallet]);
      this.log('Transaction signed', 'BUY');
      
      const signedTxBuffer = Buffer.from(transaction.serialize());
      const signedTxBase64 = signedTxBuffer.toString('base64');
      
      this.log('Executing via /execute endpoint...', 'BUY');
      
      const executeUrl = 'https://ultra-api.jup.ag/execute';
      const payload = {
        userPublicKey: this.wallet.publicKey.toString(),
        signedTransaction: signedTxBase64,
        requestId: orderData.requestId
      };
      
      const response = await fetch(executeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      
      const result = await response.json();
      
      if ((response.ok && result.txId) || result.signature) {
        const txId = result.txId || result.signature;
        this.log(`✅ TX TERKIRIM: ${txId}`, 'BUY_SUCCESS');
        return { success: true, txId };
      } else if (response.status === 400) {
        return await this.broadcastToRpc(signedTxBase64);
      } else {
        this.log(`Execute error: ${JSON.stringify(result)}`, 'BUY_ERROR');
        return { success: false };
      }
      
    } catch (error) {
      this.log(`Sign/execute error: ${error.message}`, 'BUY_ERROR');
      return await this.broadcastToRpc(txBase64);
    }
  }
  
  async broadcastToRpc(signedTxBase64) {
    try {
      this.log('Broadcasting to RPC...', 'BUY');
      
      const txBuffer = Buffer.from(signedTxBase64, 'base64');
      const transaction = VersionedTransaction.deserialize(txBuffer);
      
      const signature = await this.connection.sendTransaction(transaction, {
        maxRetries: 3,
        preflightCommitment: 'confirmed'
      });
      
      this.log(`✅ TX BROADCAST: ${signature}`, 'BUY_SUCCESS');
      return { success: true, txId: signature };
      
    } catch (error) {
      this.log(`RPC error: ${error.message}`, 'BUY_ERROR');
      return { success: false };
    }
  }
  
  async executeBuyTransaction(coinName, symbol, tokenAddress) {
    try {
      console.log('     ⏳ Ambil quote...');
      
      const SOL_MINT = 'So11111111111111111111111111111111111111112';
      const amount = Math.floor(this.buyAmount * 1e9);
      
      const quote = await this.getJupiterQuote(
        SOL_MINT,
        tokenAddress,
        amount,
        this.wallet.publicKey.toString()
      );
      
      if (!quote.success) {
        console.log('     ❌ Quote gagal');
        return;
      }
      
      console.log('     ✅ QUOTE OK');
      console.log(`        Send: ${this.buyAmount} SOL`);
      console.log(`        Get: ~${quote.outAmount.toFixed(6)} ${symbol}`);
      console.log(`        Impact: ${quote.priceImpact.toFixed(2)}%`);
      
      console.log('\n     🚀 Signing & Executing...');
      
      const result = await this.signAndExecuteTransaction(
        quote.swapTransaction,
        quote.orderData
      );
      
      if (result.success) {
        console.log('     ✅ TERKIRIM!');
        console.log(`        TX: ${result.txId.slice(0, 20)}...`);
        console.log(`        Explorer: https://solscan.io/tx/${result.txId}`);
        
        this.transactionHistory.push({
          timestamp: new Date().toISOString(),
          coin: coinName,
          symbol,
          amount: this.buyAmount,
          tx: result.txId,
          tokenAddress: tokenAddress
        });
        
        // Tambah ke sell queue
        this.sellQueue.push({
          coinName,
          symbol,
          tokenAddress,
          outAmount: quote.outAmount,
          buyTx: result.txId,
          sellAt: Date.now() + this.autoSellDelay
        });
        
      } else {
        console.log('     ❌ Execute failed');
      }
      
    } catch (error) {
      this.log(`Buy error: ${error.message}`, 'BUY_ERROR');
      console.log(`     ❌ Error: ${error.message.slice(0, 50)}`);
    }
  }
  
  async processSellQueue() {
    const now = Date.now();
    const toSell = this.sellQueue.filter(item => item.sellAt <= now);
    
    for (const item of toSell) {
      this.sellQueue = this.sellQueue.filter(i => i !== item);
      console.log(this.green(`\n     💰 AUTO-SELL: ${item.symbol}`));
      await this.executeSellTransaction(item.symbol, item.tokenAddress, item.outAmount);
    }
  }
  
  async executeSellTransaction(symbol, tokenAddress, amount) {
    try {
      console.log(`     ⏳ Jual ${symbol}...`);
      
      const SOL_MINT = 'So11111111111111111111111111111111111111112';
      const sellAmount = Math.floor(amount * 1e6);
      
      const quote = await this.getJupiterQuote(
        tokenAddress,
        SOL_MINT,
        sellAmount,
        this.wallet.publicKey.toString()
      );
      
      if (!quote.success) {
        console.log(`     ❌ Sell quote gagal`);
        return;
      }
      
      console.log(`     ✅ Sell quote OK`);
      console.log(`        Jual: ~${amount.toFixed(6)} ${symbol}`);
      console.log(`        Terima: ~${quote.outAmount.toFixed(9)} SOL`);
      
      const result = await this.signAndExecuteTransaction(
        quote.swapTransaction,
        quote.orderData
      );
      
      if (result.success) {
        console.log(`     ✅ SELL TERKIRIM!`);
        console.log(`        TX: ${result.txId.slice(0, 20)}...`);
        console.log(`        Explorer: https://solscan.io/tx/${result.txId}\n`);
      } else {
        console.log(`     ❌ Sell failed\n`);
      }
      
    } catch (error) {
      this.log(`Sell error: ${error.message}`, 'SELL_ERROR');
      console.log(`     ❌ Error: ${error.message.slice(0, 50)}\n`);
    }
  }
  
  getAnimChar() {
    const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    const index = Math.floor(Date.now() / 100) % frames.length;
    return frames[index];
  }
  
  // ANSI color codes
  yellow(text) {
    return `\x1b[33m${text}\x1b[0m`;
  }
  
  cyan(text) {
    return `\x1b[36m${text}\x1b[0m`;
  }
  
  green(text) {
    return `\x1b[32m${text}\x1b[0m`;
  }
  
  async fetchAndDisplay() {
    try {
      const now = Date.now();
      if (now - this.lastCheckTime < this.minCheckInterval) {
        return false;
      }
      this.lastCheckTime = now;
      
      const response = await fetch('https://api.dubdub.tv/v1/feeds?limit=1&sortBy=New&chainType=solana');
      
      if (response.status !== 200) return false;
      
      const data = await response.json();
      const docs = data.data?.docs || [];
      
      if (docs.length === 0) return false;
      
      const coin = docs[0];
      const coinId = coin._id || '';
      
      // Skip jika coin sama dengan sebelumnya
      if (coinId === this.lastCoinId) {
        return false;
      }
      
      this.lastCoinId = coinId;
      
      console.clear();
      
      console.log('\n' + '='.repeat(90));
      console.log(`  🪙 SOLANA NEWEST COIN | MAINNET 🔴`);
      console.log('='.repeat(90));
      console.log(`  ⏰ ${new Date().toLocaleString()}`);
      if (this.buyAmount > 0) {
        console.log(`  💰 Buy: ${this.buyAmount} SOL`);
        console.log(`  📊 Criteria: Followers >= 30k OR Followed by ${this.trustedProfiles.join(', ')}`);
      }
      console.log();
      
      const token = coin.token || {};
      const user = coin.userId || {};
      const metadata = coin.metaData || {};
      
      const name = token.name || 'Unknown';
      const symbol = token.symbol || 'N/A';
      const creator = user.userName || 'Anonymous';
      const followersStr = user.twitter?.followersFormatted || 'N/A';
      const followersNum = this.parseFollowers(followersStr);
      const marketCap = token.marketCap || '$0';
      const address = token.address || 'N/A';
      const taggedBy = metadata.tagUserProfile?.name || null;
      
      // Kriteria pembelian:
      // 1. Followers >= 30k
      // 2. Atau di-follow oleh trusted profile (regardless of followers)
      const meetsFollowerRequirement = followersNum >= this.minFollowers;
      const isTrustedTagged = taggedBy && this.trustedProfiles.some(p => 
        taggedBy.toLowerCase().includes(p.toLowerCase()) || 
        p.toLowerCase().includes(taggedBy.toLowerCase())
      );
      const shouldBuy = (meetsFollowerRequirement || isTrustedTagged) && this.buyAmount > 0;
      
      if (shouldBuy) {
        if (!this.boughtCoins.has(coinId)) {
          this.boughtCoins.add(coinId);
          const anim = this.getAnimChar();
          console.log(this.yellow(`  #1. ${name} (${symbol}) 🤖 [BUYING...] ${anim}`));
          console.log(this.cyan(`      @${creator} | ${followersStr} (${followersNum.toLocaleString()})`));
          if (taggedBy) console.log(this.cyan(`      📌 Followed by: ${taggedBy}`));
          console.log(this.yellow(`      Cap: ${marketCap}`));
          await this.executeBuyTransaction(name, symbol, address);
          console.log();
        } else {
          console.log(this.green(`  #1. ${name} (${symbol}) ✅ [BOUGHT]`));
          console.log(this.cyan(`      @${creator} | ${followersStr}`));
          if (taggedBy) console.log(this.cyan(`      📌 Followed by: ${taggedBy}`));
          console.log();
        }
      } else {
        const status = meetsFollowerRequirement ? '⏳' : isTrustedTagged ? '⭐ (Trusted)' : '⏭️';
        const reason = isTrustedTagged && !meetsFollowerRequirement ? ` [${taggedBy}]` : '';
        const anim = status === '⏳' ? ` ${this.getAnimChar()}` : '';
        console.log(this.yellow(`  #1. ${name} (${symbol}) ${status}${reason}${anim}`));
        console.log(this.cyan(`      @${creator} | ${followersStr} (${followersNum.toLocaleString()})`));
        if (taggedBy) console.log(this.cyan(`      📌 Followed by: ${taggedBy}`));
        console.log(this.yellow(`      Cap: ${marketCap}`));
        console.log();
      }
      
      return true;
      
    } catch (error) {
      return false;
    }
  }
  
  async start() {
    try {
      console.clear();
      console.log('🚀 SOLANA AUTO-BUY (30k+ Followers Only)\n');
      
      if (!this.loadPrivateKey()) {
        return;
      }
      
      this.buyAmount = await this.getBuyAmount();
      
      console.clear();
      console.log('='.repeat(90));
      console.log('✅ READY');
      console.log('='.repeat(90));
      console.log(`Min Followers: ${(this.minFollowers / 1000).toFixed(0)}k+`);
      console.log(`Amount: ${this.buyAmount} SOL per coin`);
      console.log(`Wallet: ${this.wallet.publicKey.toString()}`);
      console.log(`Network: MAINNET`);
      console.log('\n🔄 Monitoring... (Ctrl+C to stop)\n');
      this.log('Configuration complete', 'STARTUP');
      
      // Monitor loop dengan delay < 1 detik
      const monitorInterval = setInterval(async () => {
        await this.fetchAndDisplay();
        await this.processSellQueue();
      }, 100);
      
      // Graceful shutdown
      process.on('SIGINT', () => {
        clearInterval(monitorInterval);
        console.clear();
        console.log('\n✋ Stopped');
        console.log(`📊 Bought: ${this.boughtCoins.size} coins`);
        if (this.transactionHistory.length > 0) {
          console.log('\n📝 Transactions:');
          this.transactionHistory.slice(-5).forEach(tx => {
            console.log(`   - ${tx.coin}: ${tx.amount} SOL`);
          });
        }
        console.log(`\n📄 Log: ${this.logFile}\n`);
        this.log('=== STOPPED ===', 'SHUTDOWN');
        process.exit(0);
      });
      
    } catch (error) {
      console.error('❌ Fatal error:', error);
      this.log(`Fatal error: ${error.message}`, 'ERROR');
    }
  }
}

// Run
const bot = new SolanaAutoBuyBot();
bot.start();