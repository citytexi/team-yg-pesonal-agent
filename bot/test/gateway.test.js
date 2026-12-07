import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Events } from "discord.js";
import { startGateway, createThreadAdapter } from "../src/gateway.js";
import {
  CODE_TASK_CANCELED,
  CODE_TASK_DISABLED,
  CODE_TASK_EMPTY,
  CODE_TASK_FINISHED,
  CODE_TASK_IMPLEMENTING,
  CODE_TASK_JDWP_OPEN,
  CODE_TASK_NOT_REQUESTER,
  CODE_TASK_NOTHING_TO_CANCEL,
  CODE_TASK_RUNNING,
  CODE_TASK_NOT_READY,
  CODE_TASK_SEE_THREAD,
  codeTaskFailed,
} from "../src/replies.js";

const BOT = "111222333";
const config = { guildId: "guild-1", allowedChannelIds: ["channel-1"], discordToken: "unused" };

function fakeClient() {
  const client = new EventEmitter();
  client.user = { id: BOT };
  client.login = async () => {};
  return client;
}

// repliedToBot mirrors Discord: replying to the bot with the reply ping on puts
// the bot in mentions.users even though the body carries no mention.
function fakeThread(id) {
  return {
    id,
    sendTyping: async () => {},
    send: async () => ({ edit: async () => {} }),
  };
}

function fakeMessage({
  content,
  inThread = false,
  ownThread = false,
  repliedToBot = false,
  authorIsBot = false,
  name = "일반 스레드",
}) {
  const calls = { startThread: [], create: [], reply: [] };
  const message = {
    calls,
    startThread: async (options) => {
      calls.startThread.push(options);
      return fakeThread("started-1");
    },
    reply: async (options) => {
      calls.reply.push(options);
    },
    author: { bot: authorIsBot, id: "user-1" },
    guildId: "guild-1",
    content,
    mentions: { users: new Map(repliedToBot ? [[BOT, {}]] : []) },
    channel: {
      id: inThread ? "thread-1" : "channel-1",
      parentId: inThread ? "channel-1" : null,
      ownerId: ownThread ? BOT : "user-1",
      name,
      isThread: () => inThread,
      parent: {
        threads: {
          create: async (options) => {
            calls.create.push(options);
            return fakeThread("created-1");
          },
        },
      },
    },
  };
  return message;
}

// By default handleSaju opens the thread like the real one does after the limiter.
async function deliver(message, { openThread = true } = {}) {
  const questions = [];
  const client = fakeClient();
  await startGateway({
    config,
    client,
    log: () => {},
    handle: async ({ question }) => questions.push(question),
    handleFigma: async () => questions.push("figma"),
    handleSaju: async ({ question, resolveThread }) => {
      questions.push(`saju:${question}`);
      if (openThread) await resolveThread();
    },
  });
  const [listener] = client.listeners(Events.MessageCreate);
  await listener(message);
  return questions;
}

test("채널에서 봇을 멘션하면 질문을 넘긴다", async () => {
  assert.deepEqual(await deliver(fakeMessage({ content: `<@${BOT}> G-001 인셋 몇이야` })), ["G-001 인셋 몇이야"]);
});

test("봇이 만든 스레드라도 멘션이 없으면 반응하지 않는다", async () => {
  assert.deepEqual(
    await deliver(fakeMessage({ content: "그럼 C-102는?", inThread: true, ownThread: true })),
    [],
  );
});

test("봇이 만든 스레드에서 멘션하면 되물음을 넘긴다", async () => {
  assert.deepEqual(
    await deliver(fakeMessage({ content: `<@${BOT}> 그럼 C-102는?`, inThread: true, ownThread: true })),
    ["그럼 C-102는?"],
  );
});

test("봇 메시지에 답장만 하고 본문에 멘션이 없으면 반응하지 않는다", async () => {
  assert.deepEqual(
    await deliver(fakeMessage({ content: "그럼 C-102는?", inThread: true, ownThread: true, repliedToBot: true })),
    [],
  );
});

test("봇이 쓴 메시지는 멘션이 있어도 반응하지 않는다", async () => {
  assert.deepEqual(await deliver(fakeMessage({ content: `<@${BOT}> 질문`, authorIsBot: true })), []);
});

test("멘션뿐인 메시지에는 반응하지 않는다", async () => {
  assert.deepEqual(await deliver(fakeMessage({ content: `<@${BOT}>` })), []);
});

const SAJU_NAME = "🔮 사주 2026-10-23";

test("채널의 !사주는 사주 핸들러와 새 스레드로 간다", async () => {
  const message = fakeMessage({ content: `<@${BOT}> !사주 1990-05-15 남` });
  assert.deepEqual(await deliver(message), ["saju:1990-05-15 남"]);
  assert.equal(message.calls.startThread.length, 1);
  assert.ok(message.calls.startThread[0].name.startsWith("🔮 사주"));
  assert.ok(!message.calls.startThread[0].name.includes("1990"));
});

test("입력이 빈 !사주는 입력 폼 요청을 넘긴다", async () => {
  assert.deepEqual(await deliver(fakeMessage({ content: `<@${BOT}> !사주` })), [
    "saju:사주를 보려고 해. 입력 폼을 보여 줘.",
  ]);
});

test("봇 소유 사주 스레드에서는 본문 전체가 사주 핸들러로 간다", async () => {
  const message = fakeMessage({
    content: `<@${BOT}> 07:30 서울`,
    inThread: true,
    ownThread: true,
    name: SAJU_NAME,
  });
  assert.deepEqual(await deliver(message), ["saju:07:30 서울"]);
  assert.equal(message.calls.create.length, 0);
});

test("사주 스레드에서 !사주를 붙여도 접두어를 뗀다", async () => {
  const message = fakeMessage({
    content: `<@${BOT}> !사주 07:30`,
    inThread: true,
    ownThread: true,
    name: SAJU_NAME,
  });
  assert.deepEqual(await deliver(message), ["saju:07:30"]);
});

test("사주 스레드에서는 figma도 사주 핸들러로 간다", async () => {
  const message = fakeMessage({
    content: `<@${BOT}> figma`,
    inThread: true,
    ownThread: true,
    name: SAJU_NAME,
  });
  assert.deepEqual(await deliver(message), ["saju:figma"]);
});

test("봇 소유 일반 스레드의 !사주는 새 스레드를 열고 안내한다", async () => {
  const message = fakeMessage({ content: `<@${BOT}> !사주 07:30`, inThread: true, ownThread: true });
  assert.deepEqual(await deliver(message), ["saju:07:30"]);
  assert.equal(message.calls.create.length, 1);
  assert.ok(message.calls.create[0].name.startsWith("🔮 사주"));
  assert.equal(message.calls.reply.length, 1);
  assert.ok(message.calls.reply[0].content.includes("<#"));
});

test("사람 소유 스레드의 !사주도 새 스레드를 연다", async () => {
  const message = fakeMessage({ content: `<@${BOT}> !사주 07:30`, inThread: true });
  assert.deepEqual(await deliver(message), ["saju:07:30"]);
  assert.equal(message.calls.create.length, 1);
  assert.ok(message.calls.reply[0].content.includes("<#"));
});

test("사람 소유 스레드는 이름이 사주여도 일반 질문으로 간다", async () => {
  const message = fakeMessage({ content: `<@${BOT}> 07:30`, inThread: true, name: SAJU_NAME });
  assert.deepEqual(await deliver(message), ["07:30"]);
});

test("한도 거절로 스레드를 열지 않으면 새 스레드도 안내도 없다", async () => {
  const message = fakeMessage({ content: `<@${BOT}> !사주 07:30`, inThread: true });
  assert.deepEqual(await deliver(message, { openThread: false }), ["saju:07:30"]);
  assert.equal(message.calls.create.length, 0);
  assert.equal(message.calls.reply.length, 0);
});

// ---- code task ----------------------------------------------------------------------------

function fakeCodeTask({ threadStates = {}, results = {} } = {}) {
  const calls = [];
  const result = (name, fallback) => results[name] ?? fallback;
  return {
    calls,
    start: async (args) => {
      calls.push(["start", args.userId, args.request]);
      if (results.openThread) {
        const thread = await args.openThread("🛠 작업 · x");
        calls.push(["opened", thread.id]);
      }
      return result("start", { status: "awaiting", threadId: "t1" });
    },
    confirm: async (args) => {
      calls.push(["confirm", args.userId, args.jobId]);
      return result("confirm", { status: "pr-opened" });
    },
    revise: async (args) => {
      calls.push(["revise", args.userId, args.threadId, args.feedback]);
      return result("revise", { status: "awaiting" });
    },
    cancel: async (args) => {
      calls.push(["cancel", args.userId, args.threadId ?? args.jobId]);
      return result("cancel", { status: "canceled", reply: CODE_TASK_CANCELED });
    },
    threadState: (id) => threadStates[id] ?? null,
  };
}

async function deliverCodeTask(message, codeTask) {
  const client = fakeClient();
  await startGateway({
    config,
    client,
    log: () => {},
    handle: async () => {},
    handleFigma: async () => {},
    handleSaju: async () => {},
    codeTask,
  });
  const [listener] = client.listeners(Events.MessageCreate);
  await listener(message);
}

const TASK_THREAD = "🛠 작업 · 버튼 색";
const replyTexts = (message) => message.calls.reply.map((r) => r.content);

test("채널의 !작업은 서비스 start로 요청 문자열을 넘긴다", async () => {
  const codeTask = fakeCodeTask();
  await deliverCodeTask(fakeMessage({ content: `<@${BOT}> !작업 버튼 색 바꿔` }), codeTask);
  assert.deepEqual(codeTask.calls, [["start", "user-1", "버튼 색 바꿔"]]);
});

test("빈 !작업은 start 없이 사용법을 답한다", async () => {
  const codeTask = fakeCodeTask();
  const message = fakeMessage({ content: `<@${BOT}> !작업` });
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(codeTask.calls, []);
  assert.deepEqual(replyTexts(message), [CODE_TASK_EMPTY]);
});

test("codeTask가 없으면 !작업은 DISABLED로 답한다", async () => {
  const message = fakeMessage({ content: `<@${BOT}> !작업 뭐든` });
  await deliverCodeTask(message, undefined);
  assert.deepEqual(replyTexts(message), [CODE_TASK_DISABLED]);
});

test("허용 채널이 아니면 !작업도 무시한다", async () => {
  const codeTask = fakeCodeTask();
  const message = fakeMessage({ content: `<@${BOT}> !작업 뭐든` });
  message.channel.id = "other";
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(codeTask.calls, []);
});

test("스레드가 없는 거절 상태는 reply를 메시지에 답한다", async () => {
  const codeTask = fakeCodeTask({ results: { start: { status: "not-allowed", reply: "허용 안 됨" } } });
  const message = fakeMessage({ content: `<@${BOT}> !작업 뭐든` });
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(replyTexts(message), ["허용 안 됨"]);
});

test("reply가 없는 jdwp-open은 상수로 답한다", async () => {
  const codeTask = fakeCodeTask({ results: { start: { status: "jdwp-open" } } });
  const message = fakeMessage({ content: `<@${BOT}> !작업 뭐든` });
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(replyTexts(message), [CODE_TASK_JDWP_OPEN]);
});

test("채널의 !작업은 새 스레드를 연다", async () => {
  const codeTask = fakeCodeTask({ results: { openThread: true } });
  const message = fakeMessage({ content: `<@${BOT}> !작업 뭐든` });
  await deliverCodeTask(message, codeTask);
  assert.equal(message.calls.startThread.length, 1);
  assert.ok(message.calls.startThread[0].name.startsWith("🛠 작업"));
});

test("일반 스레드의 !작업은 부모 채널에 새 스레드를 연다", async () => {
  const codeTask = fakeCodeTask({ results: { openThread: true } });
  const message = fakeMessage({ content: `<@${BOT}> !작업 뭐든`, inThread: true, ownThread: true });
  await deliverCodeTask(message, codeTask);
  assert.equal(message.calls.create.length, 1);
  assert.equal(message.calls.startThread.length, 0);
  assert.deepEqual(codeTask.calls[0], ["start", "user-1", "뭐든"]);
});

test("사주 스레드 안의 !작업은 사주 입력으로 간다", async () => {
  const codeTask = fakeCodeTask();
  const message = fakeMessage({
    content: `<@${BOT}> !작업 뭐든`,
    inThread: true,
    ownThread: true,
    name: SAJU_NAME,
  });
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(codeTask.calls, []);
});

const inTaskThread = (content) =>
  fakeMessage({ content: `<@${BOT}> ${content}`, inThread: true, ownThread: true, name: TASK_THREAD });

test("작업 스레드의 멘션은 awaiting이면 revise로 간다", async () => {
  const codeTask = fakeCodeTask({ threadStates: { "thread-1": "awaiting" } });
  await deliverCodeTask(inTaskThread("파일 하나만 고쳐줘"), codeTask);
  assert.deepEqual(codeTask.calls, [["revise", "user-1", "thread-1", "파일 하나만 고쳐줘"]]);
});

test("작업 스레드의 멘션은 running이면 진행 중이라고 답한다", async () => {
  const codeTask = fakeCodeTask({ threadStates: { "thread-1": "running" } });
  const message = inTaskThread("어떻게 돼가?");
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(codeTask.calls, []);
  assert.deepEqual(replyTexts(message), [CODE_TASK_RUNNING]);
});

test("작업 스레드의 멘션은 끝났거나 모르는 작업이면 FINISHED로 답한다", async () => {
  for (const state of ["finished", undefined]) {
    const codeTask = fakeCodeTask({ threadStates: { "thread-1": state } });
    const message = inTaskThread("더 해줘");
    await deliverCodeTask(message, codeTask);
    assert.deepEqual(codeTask.calls, []);
    assert.deepEqual(replyTexts(message), [CODE_TASK_FINISHED]);
  }
});

test("revise가 not-requester reply를 주면 메시지에 답한다", async () => {
  const codeTask = fakeCodeTask({
    threadStates: { "thread-1": "awaiting" },
    results: { revise: { status: "not-requester", reply: CODE_TASK_NOT_REQUESTER } },
  });
  const message = inTaskThread("고쳐줘");
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(replyTexts(message), [CODE_TASK_NOT_REQUESTER]);
});

test("revise가 running을 주면 진행 중이라고 답한다", async () => {
  const codeTask = fakeCodeTask({
    threadStates: { "thread-1": "awaiting" },
    results: { revise: { status: "running" } },
  });
  const message = inTaskThread("고쳐줘");
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(replyTexts(message), [CODE_TASK_RUNNING]);
});

test("작업 스레드의 !취소는 cancel로 가고 취소 문구를 두 번 올리지 않는다", async () => {
  const codeTask = fakeCodeTask({ threadStates: { "thread-1": "awaiting" } });
  const message = inTaskThread("!취소");
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(codeTask.calls, [["cancel", "user-1", "thread-1"]]);
  assert.deepEqual(replyTexts(message), []);
});

test("작업 스레드의 !취소가 거절되면 reply를 메시지에 답한다", async () => {
  const codeTask = fakeCodeTask({
    results: { cancel: { status: "not-requester", reply: CODE_TASK_NOT_REQUESTER } },
  });
  const message = inTaskThread("!취소");
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(replyTexts(message), [CODE_TASK_NOT_REQUESTER]);
});

test("작업 스레드가 아닌 곳의 !취소는 취소할 게 없다고 답한다", async () => {
  const codeTask = fakeCodeTask();
  const message = fakeMessage({ content: `<@${BOT}> !취소` });
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(codeTask.calls, []);
  assert.deepEqual(replyTexts(message), [CODE_TASK_NOTHING_TO_CANCEL]);
});

test("봇 소유가 아닌 스레드는 접두사가 같아도 작업 스레드가 아니다", async () => {
  const codeTask = fakeCodeTask({ threadStates: { "thread-1": "awaiting" } });
  const message = fakeMessage({
    content: `<@${BOT}> 고쳐줘`,
    inThread: true,
    ownThread: false,
    name: TASK_THREAD,
  });
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(codeTask.calls, []);
});

// ---- thread adapter ---------------------------------------------------------------------

test("스레드 어댑터는 버튼을 마지막 메시지에만 붙이고 멘션을 막는다", async () => {
  const sent = [];
  const thread = { id: "t9", url: "https://discord.test/t9", send: async (o) => sent.push(o) };
  const adapter = createThreadAdapter(thread);
  assert.equal(adapter.id, "t9");
  assert.equal(adapter.url, "https://discord.test/t9");
  await adapter.post(["a", "b", "c"], { buttons: { jobId: "j-1" } });
  assert.equal(sent.length, 3);
  assert.equal(sent[0].components, undefined);
  assert.equal(sent[1].components, undefined);
  assert.deepEqual(sent.map((s) => s.content), ["a", "b", "c"]);
  assert.ok(sent.every((s) => s.allowedMentions.parse.length === 0));
  const row = sent[2].components[0].toJSON();
  assert.deepEqual(row.components.map((c) => c.custom_id), ["codetask:confirm:j-1", "codetask:cancel:j-1"]);
  assert.deepEqual(row.components.map((c) => c.label), ["진행", "취소"]);
});

test("스레드 어댑터는 버튼 없이 올리면 components가 없다", async () => {
  const sent = [];
  const adapter = createThreadAdapter({ id: "t", send: async (o) => sent.push(o) });
  await adapter.post(["a"]);
  assert.equal(sent[0].components, undefined);
});

// ---- interactions -----------------------------------------------------------------------

function fakeInteraction(customId, { userId = "user-1", channelId = "thread-1", parentId = "channel-1" } = {}) {
  const events = [];
  return {
    events,
    customId,
    guildId: "guild-1",
    channelId,
    channel: { id: channelId, parentId, isThread: () => true },
    user: { id: userId },
    isButton: () => true,
    deferReply: async (o) => events.push(["defer", o.flags ?? o.ephemeral]),
    reply: async (o) => events.push(["reply", o.content]),
    editReply: async (o) => events.push(["edit", o.content]),
  };
}

async function press(interaction, codeTask, options = {}) {
  const client = fakeClient();
  await startGateway({
    config,
    client,
    log: () => {},
    handle: async () => {},
    handleFigma: async () => {},
    handleSaju: async () => {},
    codeTask,
    ...options,
  });
  const [listener] = client.listeners(Events.InteractionCreate);
  await listener(interaction);
}

test("진행 버튼은 defer 뒤에 confirm을 부른다", async () => {
  const interaction = fakeInteraction("codetask:confirm:j1");
  const codeTask = fakeCodeTask();
  const order = [];
  interaction.deferReply = async () => order.push("defer");
  const confirm = codeTask.confirm;
  codeTask.confirm = async (args) => {
    order.push("confirm");
    return confirm(args);
  };
  await press(interaction, codeTask);
  assert.deepEqual(order, ["defer", "confirm"]);
  assert.deepEqual(codeTask.calls, [["confirm", "user-1", "j1"]]);
});

test("진행 버튼은 오래 걸리는 confirm을 기다리지 않고 진행 안내로 끝낸다", async () => {
  const interaction = fakeInteraction("codetask:confirm:j1");
  const codeTask = fakeCodeTask();
  codeTask.confirm = () => new Promise(() => {});
  await press(interaction, codeTask, { quickMs: 5 });
  assert.equal(interaction.events[0][0], "defer");
  assert.deepEqual(interaction.events.at(-1), ["edit", CODE_TASK_IMPLEMENTING]);
});

test("서비스가 finished를 주면 낡은 버튼은 FINISHED로 답한다", async () => {
  const interaction = fakeInteraction("codetask:confirm:j1");
  const codeTask = fakeCodeTask({ results: { confirm: { status: "finished", reply: CODE_TASK_FINISHED } } });
  await press(interaction, codeTask);
  assert.deepEqual(interaction.events.at(-1), ["edit", CODE_TASK_FINISHED]);
});

test("서비스가 reply 없이 finished를 줘도 FINISHED로 답한다", async () => {
  const interaction = fakeInteraction("codetask:confirm:j1");
  const codeTask = fakeCodeTask({ results: { confirm: { status: "finished" } } });
  await press(interaction, codeTask);
  assert.deepEqual(interaction.events.at(-1), ["edit", CODE_TASK_FINISHED]);
});

test("취소 버튼은 jobId로 cancel을 부르고 요청자 거절 문구를 답한다", async () => {
  const interaction = fakeInteraction("codetask:cancel:j-2");
  const codeTask = fakeCodeTask({
    results: { cancel: { status: "not-requester", reply: CODE_TASK_NOT_REQUESTER } },
  });
  await press(interaction, codeTask);
  assert.deepEqual(codeTask.calls, [["cancel", "user-1", "j-2"]]);
  assert.deepEqual(interaction.events.at(-1), ["edit", CODE_TASK_NOT_REQUESTER]);
});

test("형식이 어긋난 codetask customId는 서비스 없이 FINISHED로 답한다", async () => {
  const ids = [
    "codetask:confirm:",
    "codetask:confirm:a b",
    "codetask:other:j1",
    "codetask:confirm:j1:x",
    `codetask:confirm:${"a".repeat(65)}`,
  ];
  for (const id of ids) {
    const interaction = fakeInteraction(id);
    const codeTask = fakeCodeTask();
    await press(interaction, codeTask);
    assert.deepEqual(codeTask.calls, [], id);
    assert.deepEqual(interaction.events, [["reply", CODE_TASK_FINISHED]], id);
  }
});

test("codetask가 아닌 customId는 건드리지 않는다", async () => {
  const interaction = fakeInteraction("other:thing");
  await press(interaction, fakeCodeTask());
  assert.deepEqual(interaction.events, []);
});

test("codeTask가 없으면 버튼은 DISABLED로 답한다", async () => {
  const interaction = fakeInteraction("codetask:confirm:j1");
  await press(interaction, undefined);
  assert.deepEqual(interaction.events, [["reply", CODE_TASK_DISABLED]]);
});

test("허용 채널 밖의 버튼은 서비스 없이 FINISHED로 답한다", async () => {
  const outside = fakeInteraction("codetask:confirm:j1", { parentId: "elsewhere" });
  const codeTask = fakeCodeTask();
  await press(outside, codeTask);
  assert.deepEqual(codeTask.calls, []);
  assert.deepEqual(outside.events, [["reply", CODE_TASK_FINISHED]]);
});

test("onReady는 ClientReady에서 한 번 불린다", async () => {
  const client = fakeClient();
  let ready = 0;
  await startGateway({
    config,
    client,
    log: () => {},
    handle: async () => {},
    handleFigma: async () => {},
    handleSaju: async () => {},
    onReady: async () => {
      ready += 1;
    },
  });
  client.emit(Events.ClientReady, { user: { tag: "bot#1" } });
  await new Promise((r) => setImmediate(r));
  assert.equal(ready, 1);
});

test("빠르게 끝난 confirm의 성공 상태는 스레드 확인 안내로 답한다", async () => {
  for (const status of ["opened", "pr-opened", "no-changes", "violations", "canceled"]) {
    const interaction = fakeInteraction("codetask:confirm:j1");
    await press(interaction, fakeCodeTask({ results: { confirm: { status } } }));
    assert.deepEqual(interaction.events.at(-1), ["edit", CODE_TASK_SEE_THREAD], status);
  }
});

test("confirm이 던지면 실패 문구로 답한다", async () => {
  const interaction = fakeInteraction("codetask:confirm:j1");
  const codeTask = fakeCodeTask();
  codeTask.confirm = async () => {
    throw new Error("boom");
  };
  await press(interaction, codeTask);
  assert.deepEqual(interaction.events.at(-1), ["edit", codeTaskFailed()]);
});

test("준비 전에는 !작업, !취소, 스레드 멘션, 버튼 모두 서비스 없이 준비 중이라고 답한다", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const codeTask = fakeCodeTask({ threadStates: { "thread-1": "awaiting" } });
  const client = fakeClient();
  await startGateway({
    config,
    client,
    log: () => {},
    handle: async () => {},
    handleFigma: async () => {},
    handleSaju: async () => {},
    codeTask,
    onReady: () => gate,
  });
  const [onMessage] = client.listeners(Events.MessageCreate);
  const [onInteraction] = client.listeners(Events.InteractionCreate);
  client.emit(Events.ClientReady, { user: { tag: "bot#1" } });

  const messages = [
    fakeMessage({ content: `<@${BOT}> !작업 뭐든` }),
    fakeMessage({ content: `<@${BOT}> !취소` }),
    inTaskThread("고쳐줘"),
  ];
  for (const message of messages) {
    await onMessage(message);
    assert.deepEqual(replyTexts(message), [CODE_TASK_NOT_READY]);
  }
  const interaction = fakeInteraction("codetask:confirm:j1");
  await onInteraction(interaction);
  assert.deepEqual(interaction.events, [["reply", CODE_TASK_NOT_READY]]);
  assert.deepEqual(codeTask.calls, []);

  release();
  await new Promise((r) => setImmediate(r));
  await onMessage(fakeMessage({ content: `<@${BOT}> !작업 뭐든` }));
  assert.deepEqual(codeTask.calls, [["start", "user-1", "뭐든"]]);
});

test("준비 훅이 실패해도 입구는 열린다", async () => {
  const codeTask = fakeCodeTask();
  const client = fakeClient();
  await startGateway({
    config,
    client,
    log: () => {},
    handle: async () => {},
    handleFigma: async () => {},
    handleSaju: async () => {},
    codeTask,
    onReady: async () => {
      throw new Error("x");
    },
  });
  client.emit(Events.ClientReady, { user: { tag: "bot#1" } });
  await new Promise((r) => setImmediate(r));
  const [onMessage] = client.listeners(Events.MessageCreate);
  await onMessage(fakeMessage({ content: `<@${BOT}> !작업 뭐든` }));
  assert.equal(codeTask.calls.length, 1);
});

test("start가 던지면 메시지에 실패 문구로 답한다", async () => {
  const codeTask = fakeCodeTask();
  codeTask.start = async () => {
    throw new Error("boom");
  };
  const message = fakeMessage({ content: `<@${BOT}> !작업 뭐든` });
  await deliverCodeTask(message, codeTask);
  assert.deepEqual(replyTexts(message), [codeTaskFailed()]);
  assert.deepEqual(message.calls.reply[0].allowedMentions, { parse: [] });
});

test("revise와 cancel이 던져도 실패 문구로 답한다", async () => {
  const codeTask = fakeCodeTask({ threadStates: { "thread-1": "awaiting" } });
  codeTask.revise = async () => {
    throw new Error("boom");
  };
  codeTask.cancel = async () => {
    throw new Error("boom");
  };
  for (const content of ["고쳐줘", "!취소"]) {
    const message = inTaskThread(content);
    await deliverCodeTask(message, codeTask);
    assert.deepEqual(replyTexts(message), [codeTaskFailed()], content);
  }
});
