import {
  Client,
  GatewayIntentBits,
  Events,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} from "discord.js";
import {
  threadName,
  THINKING,
  figmaThreadName,
  FIGMA_RUNNING,
  SAJU_THREAD_PREFIX,
  SAJU_THINKING,
  SAJU_EMPTY_INPUT,
  sajuThreadName,
  sajuMovedText,
  CODE_TASK_THREAD_PREFIX,
  CODE_TASK_DISABLED,
  CODE_TASK_EMPTY,
  CODE_TASK_FINISHED,
  CODE_TASK_RUNNING,
  CODE_TASK_NOT_READY,
  CODE_TASK_SEE_THREAD,
  CODE_TASK_IMPLEMENTING,
  CODE_TASK_CANCELED,
  CODE_TASK_NOTHING_TO_CANCEL,
  CODE_TASK_JDWP_OPEN,
  CODE_TASK_QUARANTINE_HELD,
  CODE_TASK_CI_NOT_READY,
  CODE_TASK_NOT_ALLOWED,
  CODE_TASK_NOT_REQUESTER,
  CODE_TASK_DAILY_LIMIT,
  codeTaskBusy,
  codeTaskFailed,
  codeTaskMovedText,
} from "./replies.js";
import { parseCommand } from "./command.js";
import { mentionsBot, stripBotMention } from "./mention.js";

// Every user-facing string lives in replies.js. Nothing in this file writes one.
const SILENT = { allowedMentions: { parse: [] } };

function isAllowedChannel(message, config) {
  const parentId = message.channel.isThread() ? message.channel.parentId : message.channel.id;
  return config.allowedChannelIds.includes(parentId);
}

const BUTTON_ID = /^codetask:(confirm|cancel):([A-Za-z0-9-]{1,64})$/;
// How long a button press waits for the service before it answers "working on it".
// The interaction token lives 15 minutes; the pipeline can run for an hour.
const QUICK_ANSWER_MS = 2000;

// Used only when the service returns a status without reply text.
function statusText(status, threadId) {
  switch (status) {
    case "disabled":
      return CODE_TASK_DISABLED;
    case "ci-not-ready":
      return CODE_TASK_CI_NOT_READY;
    case "not-allowed":
      return CODE_TASK_NOT_ALLOWED;
    case "not-requester":
      return CODE_TASK_NOT_REQUESTER;
    case "jdwp-open":
      return CODE_TASK_JDWP_OPEN;
    case "quarantined":
      return CODE_TASK_QUARANTINE_HELD;
    case "daily-limit":
      return CODE_TASK_DAILY_LIMIT;
    case "busy":
      return codeTaskBusy(threadId);
    case "finished":
      return CODE_TASK_FINISHED;
    case "running":
      return CODE_TASK_RUNNING;
    case "failed":
      return codeTaskFailed();
    default:
      return null;
  }
}

function buttonRow(jobId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`codetask:confirm:${jobId}`).setLabel("진행").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`codetask:cancel:${jobId}`).setLabel("취소").setStyle(ButtonStyle.Secondary),
  );
}

// The service sees a Discord thread only through this shape. Buttons go on the
// last message so they sit under the plan notice.
export function createThreadAdapter(thread) {
  return {
    id: thread.id,
    url: thread.url,
    post: async (texts, { buttons } = {}) => {
      for (let i = 0; i < texts.length; i += 1) {
        const payload = { content: texts[i], ...SILENT };
        if (buttons && i === texts.length - 1) payload.components = [buttonRow(buttons.jobId)];
        await thread.send(payload);
      }
    },
  };
}

export function createClient() {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });
}

export async function startGateway({
  config,
  handle,
  handleFigma,
  handleSaju,
  codeTask,
  onReady,
  quickMs = QUICK_ANSWER_MS,
  client,
  log = console.log,
}) {
  // Code task entry stays closed until the startup hook (stale-lock recovery)
  // settles; a task accepted earlier would have its fresh lock deleted.
  let codeTaskReady = !onReady;

  client.on(Events.MessageCreate, async (message) => {
    try {
      if (message.author.bot) return;
      if (message.guildId !== config.guildId) return;
      if (!isAllowedChannel(message, config)) return;

      // Mention only, in our own thread too. Answering every message there made
      // the bot reply to a whole conversation it was not part of.
      if (!mentionsBot(message.content, client.user.id)) return;

      const inThread = message.channel.isThread();
      const body = stripBotMention(message.content, client.user.id);
      if (body.length === 0) return;

      const command = parseCommand(body);

      // `getThread` runs only when the handler calls resolveThread, i.e. after
      // the limiter accepted the request. A rejected request opens nothing.
      const resolveThreadAs = ({ waiting, getThread }) => async () => {
        const thread = await getThread();

        await thread.sendTyping();
        const placeholder = await thread.send({ content: waiting, ...SILENT });
        let first = true;

        return {
          threadId: thread.id,
          // Answers quote the wiki, which can contain <@id> shaped text. Without
          // allowedMentions that text pings real people.
          postMessages: async (messages) => {
            for (const text of messages) {
              if (first) {
                await placeholder.edit({ content: text, ...SILENT });
                first = false;
              } else {
                await thread.send({ content: text, ...SILENT });
              }
            }
          },
        };
      };

      const startThreadAs = (name) => () =>
        inThread
          ? message.channel
          : message.startThread({ name, type: ChannelType.PublicThread });

      const replyDirect = (text) => message.reply({ content: text, ...SILENT });

      const sajuArgs = (input, getThread) => ({
        userId: message.author.id,
        question: input.length > 0 ? input : SAJU_EMPTY_INPUT,
        resolveThread: resolveThreadAs({ waiting: SAJU_THINKING, getThread }),
        replyDirect,
      });

      // Checked before parseCommand: inside a saju thread every body is saju
      // input, including text that would otherwise parse as another command.
      const inOwnSajuThread =
        inThread &&
        message.channel.ownerId === client.user.id &&
        message.channel.name?.startsWith(SAJU_THREAD_PREFIX);
      if (inOwnSajuThread) {
        const input = command.kind === "saju" ? command.input : body;
        await handleSaju(sajuArgs(input, () => message.channel));
        return;
      }

      const inOwnCodeTaskThread =
        inThread &&
        message.channel.ownerId === client.user.id &&
        message.channel.name?.startsWith(CODE_TASK_THREAD_PREFIX);

      const failedReply = async (error) => {
        log("code task error", error?.message ?? error);
        await replyDirect(codeTaskFailed());
      };

      const isCodeTaskEntry =
        command.kind === "code-task" ||
        command.kind === "code-task-cancel" ||
        (inOwnCodeTaskThread && codeTask);
      if (isCodeTaskEntry && codeTask && !codeTaskReady) {
        await replyDirect(CODE_TASK_NOT_READY);
        return;
      }

      if (command.kind === "code-task-cancel") {
        if (!codeTask || !inOwnCodeTaskThread) {
          await replyDirect(CODE_TASK_NOTHING_TO_CANCEL);
          return;
        }
        let outcome;
        try {
          outcome = await codeTask.cancel({
            userId: message.author.id,
            threadId: message.channel.id,
          });
        } catch (error) {
          await failedReply(error);
          return;
        }
        // The service already posted the cancel text to the thread.
        if (outcome.reply && outcome.status !== "canceled") await replyDirect(outcome.reply);
        return;
      }

      if (inOwnCodeTaskThread && codeTask) {
        const feedback = command.kind === "code-task" ? command.request : body;
        const state = codeTask.threadState(message.channel.id);
        if (state === "running") {
          await replyDirect(CODE_TASK_RUNNING);
        } else if (state !== "awaiting") {
          await replyDirect(CODE_TASK_FINISHED);
        } else if (feedback.length === 0) {
          await replyDirect(CODE_TASK_EMPTY);
        } else {
          let outcome;
          try {
            outcome = await codeTask.revise({
              userId: message.author.id,
              threadId: message.channel.id,
              feedback,
            });
          } catch (error) {
            await failedReply(error);
            return;
          }
          const text = outcome.reply ?? (outcome.status === "running" ? CODE_TASK_RUNNING : null);
          if (text) await replyDirect(text);
        }
        return;
      }

      if (command.kind === "code-task") {
        if (!codeTask) {
          await replyDirect(CODE_TASK_DISABLED);
          return;
        }
        if (command.request.length === 0) {
          await replyDirect(CODE_TASK_EMPTY);
          return;
        }
        // A task never shares a thread with another conversation, so it opens
        // a fresh thread, beside this one when we are already inside a thread.
        const openThread = async (name) => {
          if (!inThread) {
            return createThreadAdapter(
              await message.startThread({ name, type: ChannelType.PublicThread }),
            );
          }
          const created = await message.channel.parent.threads.create({
            name,
            type: ChannelType.PublicThread,
          });
          await message.reply({ content: codeTaskMovedText(created.id), ...SILENT });
          return createThreadAdapter(created);
        };
        let outcome;
        try {
          outcome = await codeTask.start({
            userId: message.author.id,
            request: command.request,
            openThread,
          });
        } catch (error) {
          await failedReply(error);
          return;
        }
        const text = outcome.reply ?? statusText(outcome.status, outcome.threadId);
        if (text && !outcome.threadId) await replyDirect(text);
        return;
      }

      if (command.kind === "saju") {
        const getThread = inThread
          ? async () => {
              // A saju session must not share a thread with another kind of
              // conversation, so it moves to a fresh thread beside this one.
              const created = await message.channel.parent.threads.create({
                name: sajuThreadName(),
                type: ChannelType.PublicThread,
              });
              await message.reply({ content: sajuMovedText(created.id), ...SILENT });
              return created;
            }
          : startThreadAs(sajuThreadName());
        await handleSaju(sajuArgs(command.input, getThread));
        return;
      }

      if (command.kind === "figma") {
        await handleFigma({
          userId: message.author.id,
          resolveThread: resolveThreadAs({
            waiting: FIGMA_RUNNING,
            getThread: startThreadAs(figmaThreadName()),
          }),
          replyDirect,
        });
        return;
      }

      await handle({
        userId: message.author.id,
        question: command.question,
        resolveThread: resolveThreadAs({
          waiting: THINKING,
          getThread: startThreadAs(threadName(command.question)),
        }),
        replyDirect,
      });
    } catch (error) {
      log("gateway error", error?.message ?? error);
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (!interaction.isButton() || !interaction.customId?.startsWith("codetask:")) return;
      const ephemeral = { flags: MessageFlags.Ephemeral };
      const parentId = interaction.channel?.isThread?.()
        ? interaction.channel.parentId
        : interaction.channelId;
      if (interaction.guildId !== config.guildId || !config.allowedChannelIds.includes(parentId)) {
        await interaction.reply({ content: CODE_TASK_FINISHED, ...ephemeral });
        return;
      }
      if (!codeTask) {
        await interaction.reply({ content: CODE_TASK_DISABLED, ...ephemeral });
        return;
      }
      if (!codeTaskReady) {
        await interaction.reply({ content: CODE_TASK_NOT_READY, ...ephemeral });
        return;
      }
      const parsed = BUTTON_ID.exec(interaction.customId);
      if (!parsed) {
        await interaction.reply({ content: CODE_TASK_FINISHED, ...ephemeral });
        return;
      }
      const [, action, jobId] = parsed;

      // Acknowledge first: confirm() runs the whole pipeline before it returns.
      await interaction.deferReply(ephemeral);
      const userId = interaction.user.id;
      const settled = Promise.resolve()
        .then(() =>
          action === "confirm" ? codeTask.confirm({ userId, jobId }) : codeTask.cancel({ userId, jobId }),
        )
        .then(
          (value) => ({ value }),
          (error) => {
            log("code task button error", error?.message ?? error);
            return { error };
          },
        );

      const working = action === "confirm" ? CODE_TASK_IMPLEMENTING : CODE_TASK_CANCELED;
      let timer;
      const result = await Promise.race([
        settled,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ pending: true }), quickMs);
        }),
      ]);
      clearTimeout(timer);

      let text;
      if (result.pending) text = working;
      else if (result.error) text = codeTaskFailed();
      else text = result.value.reply ?? statusText(result.value.status) ?? CODE_TASK_SEE_THREAD;
      await interaction.editReply({ content: text, ...SILENT });
    } catch (error) {
      log("gateway interaction error", error?.message ?? error);
    }
  });

  client.once(Events.ClientReady, (ready) => {
    log(`logged in as ${ready.user.tag}`);
    if (onReady) {
      Promise.resolve()
        .then(() => onReady(ready))
        .catch((error) => log("startup hook error", error?.message ?? error))
        .finally(() => {
          codeTaskReady = true;
        });
    }
  });

  await client.login(config.discordToken);
}
