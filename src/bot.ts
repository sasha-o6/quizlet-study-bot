import { Bot, session, Context } from 'grammy';
import { prisma } from './services/prisma.service';
import { quizletService } from './services/quizlet.service';
import { notificationService } from './services/notification.service';
import { mergeUserSets } from './services/user-sets';

// Basic error handling for bot
const botToken = process.env.BOT_TOKEN;
if (!botToken) {
  throw new Error('BOT_TOKEN is missing');
}

export const bot = new Bot(botToken);

// Middleware to ensure user exists in DB
bot.use(async (ctx, next) => {
  if (ctx.from?.id) {
    // Simple upsert logic could go here, or just lazy load in commands
  }
  await next();
});

// Commands
bot.command('start', async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;

  try {
    await prisma.user.upsert({
      where: { telegramId: BigInt(userId) },
      update: { isActive: true },
      create: { telegramId: BigInt(userId) }
    });

    // Send a welcome message with a prominent inline button to open the Web App
    const webAppUrl = process.env.WEBAPP_URL || 'https://google.com'; // Fallback for now

    ctx.reply('Welcome back! I will help you learn vocabulary.\n\nTap the button below to open the Mini App and view your progress, add sets, or manage settings.', {
      reply_markup: {
        inline_keyboard: [[
          { text: '📱 Open Mini App', web_app: { url: webAppUrl } }
        ]]
      }
    });
  } catch (e) {
    console.error(e);
    ctx.reply('Error starting bot.');
  }
});

bot.command('add', async (ctx) => {
  const url = ctx.match;
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!url) {
    return ctx.reply('Please provide a Quizlet URL: /add https://quizlet.com/...');
  }

  // Reply immediately to acknowledge command
  await ctx.reply('⏳ Starting sync... This might take a minute.');

  // Process in background so other users/commands are not blocked
  (async () => {
    try {
      // Find internal user ID
      const user = await prisma.user.findUnique({ where: { telegramId: BigInt(userId) } });
      if (!user) {
        return ctx.reply('User not found. Run /start first.');
      }

      let statusMessage: { message_id: number } | undefined;
      try {
        statusMessage = await ctx.reply('⏳ Starting sync...');
      } catch (e) {
        // Fallback if reply fails?
      }

      const progressCallback = async (msg: string) => {
        if (statusMessage) {
          try {
            // Avoid rate limits by not updating too often? 
            // Bot API handles it mostly, but good to be safe.
            // For now, we update on every call.
            await ctx.api.editMessageText(ctx.chat!.id, statusMessage.message_id, msg, { parse_mode: 'Markdown' });
          } catch (e) {
            // Ignore "message is not modified"
          }
        }
      };

      // Helper: re-fetch user with sets and send a word batch from the just-added set(s)
      const sendFirstBatch = async (addedSetIds?: number[]) => {
        const freshUser = await prisma.user.findUnique({
          where: { telegramId: BigInt(userId) },
          include: {
            sets: { include: { words: true } },
            savedSets: { include: { set: { include: { words: true } } } }
          }
        });
        if (freshUser) {
          await notificationService.sendBatch(freshUser, addedSetIds);
        }
      };

      if (url.includes('/folders/')) {
        await progressCallback('📂 Detecting Folder...');
        const result = await quizletService.scrapeFolder(url, user.id, progressCallback);
        if (result.success) {
          let msg = `✅ **Folder Sync Complete!**\nAdded ${result.setsCount} sets with ${result.totalWords} total words.`;
          if (result.failedCount && result.failedCount > 0) {
            msg += `\n⚠️ Failed to download ${result.failedCount} sets.`;
          }
          await progressCallback(msg);

          // Send first word batch if any new words were added
          if (result.totalWords && result.totalWords > 0) {
            await sendFirstBatch(result.addedSetIds);
          }
        } else {
          await progressCallback(`❌ Failed to sync folder: ${result.error}`);
        }
      } else {
        await progressCallback('📘 Connecting to Set...');
        const result = await quizletService.scrapeSet(url, user.id, undefined, progressCallback);
        if (result.success) {
          let msg = `✅ **Success!**\nAdded ${result.count} words from "${result.title}".`;
          const message = (result as any).message;
          if (message) msg += `\n(${message})`;
          await progressCallback(msg);

          // Send first word batch if new words were actually added (not "Already exists")
          if (result.count && result.count > 0 && !message) {
            await sendFirstBatch('setId' in result && result.setId ? [result.setId] : undefined);
          }
        } else {
          const errorMsg = 'error' in result ? result.error : "Unknown error";
          await progressCallback(`❌ Failed to sync: ${errorMsg}`);
        }
      }
    } catch (e) {
      console.error(e);
      await ctx.reply('An unexpected error occurred during sync.');
    }
  })();
});

bot.command('progress', async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;

  const user = await prisma.user.findUnique({
    where: { telegramId: BigInt(userId) },
    include: {
      sets: { include: { _count: { select: { words: true } } } },
      savedSets: { include: { set: { include: { _count: { select: { words: true } } } } } }
    }
  });

  if (!user) return ctx.reply('Not registered.');

  const userSets = mergeUserSets(user.sets, user.savedSets);

  const totalWords = userSets.reduce((acc: number, s: any) => acc + s._count.words, 0);
  const totalSets = userSets.length;
  const learnedWords = await prisma.wordReview.count({
    where: { userId: user.id, isLearned: true }
  });

  let msg = `*Progres status*\n\n`;
  msg += `🔢 Set Count: ${totalSets}\n`;
  msg += `📊 Total Words: ${totalWords}\n`;
  msg += `🧠 Learned Words: ${learnedWords}\n`;
  msg += `${user.isActive ? '🟢' : '🔴'} Active: ${user.isActive ? 'Yes' : 'No'}\n`;
  msg += `⏱️ Interval: ${user.notificationInterval} mins\n`;
  msg += `🌙 Quiet Hours: ${user.quietStartHour}:00 - ${user.quietEndHour}:00\n`;

  ctx.reply(msg, { parse_mode: 'Markdown' });
});

bot.command('settings', async (ctx) => {
  // Simple command based settings for MVP
  ctx.reply('Use these commands to change settings:\n/interval [minutes] - Set notification frequency\n/batch [number] - Words per notification\n/quiet [start] [end] - Set quiet hours (0-23)');
});

bot.command('interval', async (ctx) => {
  const min = parseInt(ctx.match || '');
  if (isNaN(min) || min < 1) return ctx.reply('Invalid number.');

  await prisma.user.update({
    where: { telegramId: BigInt(ctx.from!.id) },
    data: { notificationInterval: min }
  });
  ctx.reply(`Interval set to ${min} minutes.`);
});

bot.command('batch', async (ctx) => {
  const num = parseInt(ctx.match || '');
  if (isNaN(num) || num < 1) return ctx.reply('Invalid number.');

  await prisma.user.update({
    where: { telegramId: BigInt(ctx.from!.id) },
    data: { wordsPerBatch: num }
  });
  ctx.reply(`Batch size set to ${num} words.`);
});

bot.command('quiet', async (ctx) => {
  const args = (ctx.match || '').split(' ').map(n => parseInt(n));
  if (args.length !== 2 || args.some(n => isNaN(n) || n < 0 || n > 23)) {
    return ctx.reply('Usage: /quiet [start_hour] [end_hour] (e.g., /quiet 23 7)');
  }

  await prisma.user.update({
    where: { telegramId: BigInt(ctx.from!.id) },
    data: { quietStartHour: args[0], quietEndHour: args[1] }
  });
  ctx.reply(`Quiet hours set: ${args[0]}:00 to ${args[1]}:00.`);
});

bot.command('pause', async (ctx) => {
  await prisma.user.update({
    where: { telegramId: BigInt(ctx.from!.id) },
    data: { isActive: false }
  });
  ctx.reply('Paused notifications.');
});

bot.command('resume', async (ctx) => {
  await prisma.user.update({
    where: { telegramId: BigInt(ctx.from!.id) },
    data: { isActive: true }
  });
  ctx.reply('Resumed notifications.');
});

// Handle "Mark as Learned" callback
bot.on('callback_query:data', async (ctx) => {
  const data = ctx.callbackQuery.data;
  if (data.startsWith('learn:')) {
    const wordId = parseInt(data.split(':')[1]);
    const userId = ctx.from.id;

    if (isNaN(wordId)) return ctx.answerCallbackQuery('Invalid word ID');

    try {
      // 1. Get User ID from DB
      const user = await prisma.user.findUnique({ where: { telegramId: BigInt(userId) } });
      if (!user) return ctx.answerCallbackQuery('User not found');

      // 2. Mark as learned
      await prisma.wordReview.upsert({
        where: { userId_wordId: { userId: user.id, wordId } },
        update: { isLearned: true },
        create: { userId: user.id, wordId, isLearned: true }
      });

      // 3. Update Message
      // We need to reconstruct the message with the learned word crossed out
      // And update the keyboard
      const currentMessage = ctx.callbackQuery.message?.text || '';
      const entities = ctx.callbackQuery.message?.entities || [];
      const replyMarkup = ctx.callbackQuery.message?.reply_markup;

      if (!replyMarkup) return ctx.answerCallbackQuery('Message outdated');

      // Find the button that was clicked and change it
      let buttonIndex = -1;
      let rowIndex = -1;

      replyMarkup.inline_keyboard.forEach((row, rIdx) => {
        row.forEach((btn, bIdx) => {
          // Type guard or cast to access callback_data
          if ('callback_data' in btn && btn.callback_data === data) {
            buttonIndex = bIdx;
            rowIndex = rIdx;
          }
        });
      });

      if (rowIndex !== -1 && buttonIndex !== -1) {
        // Change button to ✅
        replyMarkup.inline_keyboard[rowIndex][buttonIndex] = { text: '✅', callback_data: 'noop' };

        // Improve text update: Cross out the specific line?
        // Parsing the text properly is hard without the original data. 
        // For MVP, just update the button is enough feedback.
        // Or we can try to find the line starting with "N."

        // Let's try to strike through the text if possible. 
        // We know the button text is "[N]".
        // The line starts with "N.".

        // For now, simpler approach: just acknowledge via toast and update button.
        await ctx.editMessageReplyMarkup({ reply_markup: replyMarkup });
      }

      await ctx.answerCallbackQuery('Marked as learned! 🎉');

    } catch (e) {
      console.error('Error handling callback:', e);
      await ctx.answerCallbackQuery('Failed to update.');
    }
  } else {
    await ctx.answerCallbackQuery();
  }
});

bot.command('study', async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;

  const user = await prisma.user.findUnique({
    where: { telegramId: BigInt(userId) },
    include: {
      sets: { include: { words: true } },
      savedSets: { include: { set: { include: { words: true } } } }
    }
  });

  if (!user) {
    return ctx.reply('User not found. Run /start first.');
  }

  await ctx.reply('Here are some words to study:');
  await notificationService.sendBatch(user);
});

// Start scheduler
notificationService.init(bot);
