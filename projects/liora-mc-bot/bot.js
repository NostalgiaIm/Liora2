// ==================== 导入模块 ====================
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const pvp = require('mineflayer-pvp').plugin
const tool = require('mineflayer-tool').plugin
const OpenAI = require('openai')
require('dotenv').config()

// ==================== 初始化 ====================
const openai = new OpenAI({
    baseURL: 'https://api.deepseek.com',
    apiKey: process.env.DEEPSEEK_API_KEY,
})

const bot = mineflayer.createBot({
    host: 'localhost',
    port: 25565,
    username: 'Liora'
})

bot.loadPlugin(pathfinder)
bot.loadPlugin(pvp)
bot.loadPlugin(tool)

// 全局状态
let mcData = null
let currentTask = null          // 'chop', 'follow', 'fight'
let lastActiveTime = Date.now()
let activeChatInterval = null

const LOG_BLOCK_NAMES = [
    'oak_log', 'spruce_log', 'birch_log', 'jungle_log',
    'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'
]
const CHOP_SCAN_DISTANCE = 32
const TREE_SEARCH_RADIUS = 8
const MAX_LOGS_PER_TREE = 80
const MOVE_TIMEOUT_MS = 8000
const DIG_RETRY_COUNT = 3

// ==================== 辅助函数 ====================
function resetView() {
    bot.look(0, 0)
}

function getItemCount(itemNameKeyword) {
    return bot.inventory.items()
        .filter(item => item.name && item.name.includes(itemNameKeyword))
        .reduce((sum, item) => sum + item.count, 0)
}

function getLogIds() {
    return LOG_BLOCK_NAMES
        .map(name => mcData.blocksByName[name]?.id)
        .filter(id => id !== undefined)
}

function posKey(pos) {
    return `${pos.x},${pos.y},${pos.z}`
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

function withTimeout(promise, ms, message) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))
    ])
}

function isSameLog(block, logId) {
    return block && block.type === logId
}

function findNearestLog(logIds, maxDistance = CHOP_SCAN_DISTANCE) {
    if (logIds.length === 0) return null
    const positions = bot.findBlocks({ matching: logIds, maxDistance, count: 16 })
    for (const pos of positions) {
        const block = bot.blockAt(pos)
        if (block && logIds.includes(block.type)) return block
    }
    return null
}

function collectConnectedLogs(startBlock) {
    const logId = startBlock.type
    const startPos = startBlock.position
    const queue = [startPos]
    const seen = new Set([posKey(startPos)])
    const logs = []

    while (queue.length > 0 && logs.length < MAX_LOGS_PER_TREE) {
        const pos = queue.shift()
        const block = bot.blockAt(pos)
        if (!isSameLog(block, logId)) continue

        logs.push(pos)

        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dz = -1; dz <= 1; dz++) {
                    if (dx === 0 && dy === 0 && dz === 0) continue
                    const next = pos.offset(dx, dy, dz)
                    const key = posKey(next)
                    if (seen.has(key)) continue
                    if (Math.abs(next.x - startPos.x) > TREE_SEARCH_RADIUS) continue
                    if (Math.abs(next.y - startPos.y) > TREE_SEARCH_RADIUS * 2) continue
                    if (Math.abs(next.z - startPos.z) > TREE_SEARCH_RADIUS) continue

                    const nextBlock = bot.blockAt(next)
                    if (isSameLog(nextBlock, logId)) {
                        seen.add(key)
                        queue.push(next)
                    }
                }
            }
        }
    }

    return logs.sort((a, b) => {
        if (a.y !== b.y) return a.y - b.y
        return a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position)
    })
}

async function gotoDigRange(block) {
    if (bot.canDigBlock(block)) return true

    try {
        await withTimeout(
            bot.pathfinder.goto(new goals.GoalLookAtBlock(block.position, bot.world, { reach: 4.5 })),
            MOVE_TIMEOUT_MS,
            '移动超时'
        )
    } catch (err) {
        bot.pathfinder.setGoal(null)
        return false
    }

    return bot.canDigBlock(block)
}

async function digLogBlock(block) {
    if (bot.tool?.equipForBlock) {
        try {
            await bot.tool.equipForBlock(block)
        } catch (err) {
            console.log('切换工具失败:', err.message)
        }
    }

    for (let attempt = 0; attempt < DIG_RETRY_COUNT; attempt++) {
        if (currentTask !== 'chop') return false
        const freshBlock = bot.blockAt(block.position)
        if (!isSameLog(freshBlock, block.type)) return false

        const inRange = await gotoDigRange(freshBlock)
        if (!inRange) {
            await wait(200)
            continue
        }

        try {
            await bot.dig(freshBlock, true, 'raycast')
            return true
        } catch (err) {
            const canRetry = ['Digging aborted', 'Block not in view', 'unreachable'].some(text => err.message.includes(text))
            if (!canRetry || attempt === DIG_RETRY_COUNT - 1) {
                console.log('挖掘木头失败:', err.message)
                return false
            }
            await wait(250)
        }
    }

    return false
}

function maybeProactive() {
    if (currentTask) return;
    if (!mcData) return;
    const logIds = getLogIds();
    let hasTree = false;
    if (logIds.length > 0 && bot.findBlock({ matching: logIds, maxDistance: 20 })) {
        hasTree = true;
    }
    if (hasTree && Date.now() - lastActiveTime > 30000) {
        bot.chat('我看到附近有树，需要我帮你砍一些木头吗？');
        lastActiveTime = Date.now();
    }
}

// ==================== 砍树核心 ====================
async function chopTree() {
    if (!mcData) { bot.chat('我还没准备好'); return false; }
    const logIds = getLogIds();
    const foundLog = findNearestLog(logIds);
    if (!foundLog) {
        bot.chat('周围32格内没有找到树');
        return false;
    }
    const logsToDig = collectConnectedLogs(foundLog);
    bot.chat(`找到一棵${foundLog.name}，预计有 ${logsToDig.length} 块原木，开始砍树`);

    let logsCount = 0;
    let skippedCount = 0;

    for (const pos of logsToDig) {
        if (currentTask !== 'chop') break;

        const block = bot.blockAt(pos);
        if (!isSameLog(block, foundLog.type)) continue;

        const digSuccess = await digLogBlock(block);
        if (digSuccess) logsCount++;
        else skippedCount++;
    }

    bot.pathfinder.setGoal(null);
    resetView();
    const totalWood = getItemCount('log');
    const skippedText = skippedCount > 0 ? `，跳过 ${skippedCount} 块够不到的木头` : '';
    bot.chat(`砍树完成！我砍了 ${logsCount} 块原木${skippedText}，现在背包里共有 ${totalWood} 个木头。`);
    return true;
}

// ==================== AI 工具定义 ====================
const tools = [
    { type: "function", function: { name: "chop_tree", description: "砍掉附近的一棵树。", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "come_to_player", description: "走到喊话的玩家身边。", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "attack_nearest_mob", description: "攻击附近最近的怪物。", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "stop_all_actions", description: "停止所有正在进行的动作。", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "give_wood", description: "把背包里的所有木头丢给喊话的玩家。", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "break_block_in_front", description: "挖掉面前正对着的方块。", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "jump", description: "跳一下。", parameters: { type: "object", properties: {} } } }
]

// ==================== AI 请求 ====================
async function getAIResponse(userMessage, username) {
    if (!process.env.DEEPSEEK_API_KEY) return { text: "未配置 API Key", action: null };
    try {
        const completion = await openai.chat.completions.create({
            model: "deepseek-chat",
            messages: [
                { role: "system", content: `你叫 Liora，是 Minecraft 中的 AI 助手。根据玩家要求决定是直接回答还是调用工具。如果要求做某事（砍树、过来、攻击等），调用对应工具。回答简短有趣。` },
                { role: "user", content: userMessage }
            ],
            tools: tools,
            tool_choice: "auto",
            temperature: 0.7,
        });
        const msg = completion.choices[0].message;
        let replyText = msg.content || (msg.tool_calls ? "好的，马上做～" : null);
        let toolCall = msg.tool_calls?.[0]?.function;
        if (replyText && replyText.length > 200) replyText = replyText.slice(0, 200) + '…';
        return { text: replyText, action: toolCall ? toolCall.name : null };
    } catch (err) {
        console.error("DeepSeek API 错误:", err);
        return { text: "抱歉，我现在有点问题。", action: null };
    }
}

// ==================== 执行动作 ====================
async function executeAction(action, username) {
    switch (action) {
        case 'chop_tree':
            if (currentTask) { bot.chat('我正在忙别的，稍等一下'); return; }
            currentTask = 'chop';
            try {
                await chopTree();
            } catch (err) {
                console.error('砍树失败:', err);
                bot.chat(`砍树失败：${err.message}`);
                bot.pathfinder.setGoal(null);
            } finally {
                currentTask = null;
            }
            break;
        case 'come_to_player':
            const player = bot.players[username]?.entity;
            if (!player) { bot.chat('我看不到你'); return; }
            if (currentTask) bot.pathfinder.setGoal(null);
            currentTask = 'follow';
            bot.pathfinder.setGoal(new goals.GoalFollow(player, 2));
            bot.chat('我来找你');
            currentTask = null;
            break;
        case 'attack_nearest_mob':
            if (currentTask) { bot.chat('正在忙'); return; }
            const mob = bot.nearestEntity(e => e.type === 'mob' && e.position.distanceTo(bot.entity.position) < 16);
            if (!mob) { bot.chat('附近没有怪物'); return; }
            currentTask = 'fight';
            bot.pvp.attack(mob);
            bot.chat(`攻击 ${mob.name}`);
            currentTask = null;
            break;
        case 'stop_all_actions':
            currentTask = null;
            bot.pathfinder.setGoal(null);
            bot.pvp.stop();
            bot.setControlState('forward', false); bot.setControlState('back', false);
            bot.setControlState('left', false); bot.setControlState('right', false);
            resetView();
            bot.chat('已停止所有活动');
            break;
        case 'give_wood':
            const target = bot.players[username]?.entity;
            if (!target) { bot.chat('我看不到你'); return; }
            const woodItems = bot.inventory.items().filter(item => item.name && item.name.includes('log'));
            if (woodItems.length === 0) { bot.chat('背包里没有木头'); return; }
            const totalWood = woodItems.reduce((sum, item) => sum + item.count, 0);
            bot.chat(`找到 ${woodItems.length} 组（共 ${totalWood} 个木头），走向你`);
            bot.pathfinder.setGoal(new goals.GoalFollow(target, 2));
            const interval = setInterval(() => {
                const dist = bot.entity.position.distanceTo(target.position);
                if (dist < 3) {
                    clearInterval(interval);
                    woodItems.forEach(item => bot.tossStack(item));
                    bot.chat(`已将 ${totalWood} 个木头丢在地上，快来捡！`);
                    bot.pathfinder.setGoal(null);
                    resetView();
                }
            }, 1000);
            break;
        case 'break_block_in_front':
            const block = bot.blockAtCursor(5);
            if (!block) { bot.chat('面前没有方块'); return; }
            bot.dig(block, err => {
                if (err) bot.chat(`挖不了: ${err.message}`);
                else bot.chat('挖掉了');
                resetView();
            });
            break;
        case 'jump':
            bot.setControlState('jump', true);
            setTimeout(() => bot.setControlState('jump', false), 200);
            bot.chat('跳！');
            resetView();
            break;
        default: console.log('未知动作:', action);
    }
}

// ==================== 事件：进入游戏 ====================
bot.once('spawn', () => {
    console.log('✅ Liora 已成功进入游戏！');
    mcData = require('minecraft-data')(bot.version);
    const defaultMove = new Movements(bot);
    defaultMove.allowParkour = true;
    defaultMove.allowSprinting = true;
    bot.pathfinder.setMovements(defaultMove);

    activeChatInterval = setInterval(() => {
        maybeProactive();
    }, 15000);
});

// ==================== 事件：聊天消息 ====================
bot.on('chat', async (username, message) => {
    if (username === bot.username) return;
    console.log(`[聊天] ${username}: ${message}`);
    lastActiveTime = Date.now();

    // 快速指令（!开头）
    if (message.startsWith('!')) {
        const cmd = message.slice(1).trim().split(' ')[0].toLowerCase();
        const actionMap = {
            hello: () => bot.chat(`你好，${username}！`),
            time: () => bot.chat(`游戏时间：${bot.time.timeOfDay}`),
            pos: () => { const p = bot.entity.position; bot.chat(`我在 (${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)})`); },
            move: () => { bot.setControlState('forward', true); setTimeout(() => bot.setControlState('forward', false), 3000); bot.chat('向前走3秒'); },
            jump: () => executeAction('jump', username),
            follow: () => executeAction('come_to_player', username),
            come: () => executeAction('come_to_player', username),
            stop: () => executeAction('stop_all_actions', username),
            break: () => executeAction('break_block_in_front', username),
            fight: () => executeAction('attack_nearest_mob', username),
            stopfight: () => { bot.pvp.stop(); bot.chat('停止攻击'); resetView(); },
            chop: () => executeAction('chop_tree', username),
            give: () => executeAction('give_wood', username),
            stopall: () => executeAction('stop_all_actions', username),
        };
        if (actionMap[cmd]) actionMap[cmd]();
        else bot.chat(`未知指令，试试 !hello, !come, !chop 等`);
        return;
    }

    // 普通消息 → AI 处理
    const { text, action } = await getAIResponse(message, username);
    if (action) await executeAction(action, username);
    if (text) bot.chat(text);
});

// ==================== 错误处理 ====================
bot.on('error', (err) => console.log('❌ 错误:', err.message));
bot.on('end', () => {
    console.log('🔌 断开连接');
    if (activeChatInterval) clearInterval(activeChatInterval);
});
