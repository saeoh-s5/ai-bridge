// 이미지를 실제로 만들거나 AI에게 묻지 않고 확인할 수 있는 것들을 시험한다.
// 실행: npm test [껍데기 launcher/index.js 경로]
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-offline-"));

// 설정 화면이 비어 있을 때 Claude가 넘기는 모양 그대로 흉내 낸다.
Object.assign(process.env, {
  AI_BRIDGE_ROOT: path.join(tmp, "AI 브리지"),
  AI_BRIDGE_DATA_DIR: path.join(tmp, "data"),
  AI_BRIDGE_DEFAULT_ENGINE: "${user_config.default_engine}",
  AI_BRIDGE_GPT_EFFORT: "아무거나",
  AI_BRIDGE_GEMINI_EFFORT: "max",
  AI_BRIDGE_IMAGE_TIMEOUT_SEC: "${user_config.image_timeout_sec}",
  AI_BRIDGE_AUTO_UPDATE_CLI: "false",
  AI_BRIDGE_AUTO_UPDATE: "false",
  AI_BRIDGE_UPDATES_DIR: path.join(tmp, "updates"),
});

const sharp = (await import("sharp")).default;
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
const { config } = await import("../server/config.js");
const naming = await import("../server/naming.js");
const { classifyFailure, compareVersions } = await import("../server/engines/common.js");
const codex = await import("../server/engines/codex.js");
const { ENGINES, getEngine } = await import("../server/engines/index.js");
const { resolveReferences, listReferenceImages } = await import("../server/images.js");
const { makePreview } = await import("../server/preview.js");
const { writeImageRecord, writeAnswerRecord, appendReport } = await import("../server/record.js");
const { track, exclusive, isIdle } = await import("../server/queue.js");
const { addNotice, takeNotices } = await import("../server/state.js");
const { preflight, setupNotice, setupSentence } = await import("../server/tools/preflight.js");

let passed = 0;
const ok = (name) => {
  passed += 1;
  console.log(`  통과: ${name}`);
};

// 설정값
assert.equal(config.root, path.join(tmp, "AI 브리지"));
assert.equal(config.imagesDir, path.join(config.root, "이미지"));
assert.equal(config.referencesDir, path.join(config.root, "참고이미지"));
assert.equal(config.answersDir, path.join(config.root, "질문답변"));
assert.equal(config.defaultEngine, "gpt");
assert.equal(config.engines.gpt.effort, "high");
assert.equal(config.engines.gemini.effort, "max");
assert.equal(config.imageTimeoutMs, 400000);
assert.equal(config.imageEnabled && config.askEnabled, true);
assert.equal(config.version, JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")).version);
ok("설정: 빈 칸·잘못된 값은 기본값, 버전은 manifest와 일치");

// 이름·폴더
assert.equal(naming.cleanBaseName("포스터.png", "gpt"), "포스터");
assert.equal(naming.cleanBaseName('a:b*c?"d', "gpt"), "a_b_c__d");
assert.match(naming.cleanBaseName(undefined, "gemini", new Date(2026, 10, 27, 9, 5, 3)), /^gemini_20261127_090503$/);
assert.equal(naming.resolveImageFolder("GPT"), path.join(config.imagesDir, "GPT"));
assert.equal(naming.resolveImageFolder("Gemini", "포스터"), path.join(config.imagesDir, "Gemini", "포스터"));
assert.equal(naming.resolveImageFolder("GPT", path.join(tmp, "작업")), path.join(tmp, "작업"));
assert.equal(naming.answerBaseName("포스터 제목: 좋은 원칙은?", new Date(2026, 10, 29, 15, 3)), "2026-11-29_1503_포스터 제목 좋은 원칙은");
fs.mkdirSync(path.join(tmp, "v"));
assert.equal(naming.nextFreeName(path.join(tmp, "v"), "cat"), "cat");
fs.writeFileSync(path.join(tmp, "v", "cat.png"), "");
fs.writeFileSync(path.join(tmp, "v", "cat_v02.md"), "");
assert.equal(naming.nextFreeName(path.join(tmp, "v"), "cat"), "cat_v03");
ok("이름 규칙: 이미지\\<엔진>, 날짜 폴더 없음, _v02·_v03, 질문 기록 이름");

// 엔진
assert.deepEqual(Object.keys(ENGINES), ["gpt", "gemini"]);
assert.equal(getEngine().id, "gpt");
assert.equal(getEngine("gemini").folder, "Gemini");
assert.throws(() => getEngine("claude"), /알 수 없는 엔진/);
assert.equal(classifyFailure("Error: 401 Unauthorized"), "login");
assert.equal(classifyFailure("Please sign in to view available models"), "login");
assert.equal(classifyFailure("You've hit your usage limit. Try again in 3 hours"), "quota");
assert.equal(classifyFailure("RESOURCE_EXHAUSTED"), "quota");
assert.equal(classifyFailure("stream disconnected"), "engine_error");
assert.ok(compareVersions("0.173.0", "0.172.0") > 0 && compareVersions("0.99.0", "0.172.0") < 0);
ok("엔진 목록·오류 구분·버전 비교");

// Codex 찾기: npm 설치본, 받아 둔 것(managed)이 더 새 버전이면 그것, 같은 버전이면 managed
// 엔진이 깔린 개발 PC(Windows)에서는 실제 설치본을 찾아야 한다. 엔진이 없는 곳(다른 OS 시험)에서는 가짜 설치본만 본다.
const HAS_ENGINES = process.platform === "win32" && !process.env.AI_BRIDGE_TEST_NO_ENGINES;
const npm = codex.npmInstall() ?? (HAS_ENGINES ? null : { version: "9.9.0" });
assert.ok(npm, "이 PC의 npm Codex를 찾아야 함");
const fakeManaged = (version, finished = true) => {
  const exe = codex.exeInPackage(path.join(config.dataDir, "codex", version, "package"));
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, "");
  if (finished) fs.writeFileSync(path.join(config.dataDir, "codex", version, ".installed"), "");
};
fakeManaged("9.9.8", false);
assert.equal(ENGINES.gpt.find()?.source, HAS_ENGINES ? "npm" : undefined, "설치가 끝나지 않은 폴더는 쓰지 않음");
fakeManaged("9.9.9");
assert.deepEqual([ENGINES.gpt.find().version, ENGINES.gpt.find().source], ["9.9.9", "managed"]);
fs.rmSync(path.join(config.dataDir, "codex"), { recursive: true, force: true });
fakeManaged(npm.version);
assert.equal(ENGINES.gpt.find().source, "managed");
fs.rmSync(path.join(config.dataDir, "codex"), { recursive: true, force: true });
ok(`GPT 엔진 찾기: npm ${npm.version} · 받아 둔 것이 새것이거나 같으면 그것`);

if (HAS_ENGINES) {
  const agy = ENGINES.gemini.find();
  assert.ok(agy, "이 PC의 Antigravity를 찾아야 함");
  const agyWithVersion = await ENGINES.gemini.findWithVersion();
  assert.match(agyWithVersion.version, /^\d+\.\d+\.\d+$/);
  ok(`Gemini 엔진 찾기: ${agyWithVersion.version} (${ENGINES.gemini.sourceLabel(agy.source)})`);
} else {
  assert.equal(ENGINES.gemini.find(), null);
  ok("Gemini 엔진 찾기: 없음으로 나옴 (엔진 없는 환경)");
}

// 계정
const accounts = await import("../server/accounts.js");
assert.equal(accounts.accountName("  무료 "), "무료");
assert.equal(accounts.accountName(""), null);
assert.throws(() => accounts.accountName("a/b"), /쓸 수 없습니다/);
assert.equal(accounts.pickAccount("gpt"), "기본");
assert.equal(accounts.pickAccount("gpt", "회사"), "회사");
assert.equal(accounts.gptHome("기본"), process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
assert.equal(accounts.gptHome("무료"), path.join(config.dataDir, "profiles", "gpt", "무료"));
assert.throws(() => accounts.requireGptAccount("없는계정"), /없습니다/);
fs.mkdirSync(accounts.gptHome("무료"), { recursive: true });
assert.deepEqual(accounts.gptAccounts(), ["기본", "무료"]);
accounts.setDefaultAccount("gpt", "무료");
assert.equal(accounts.pickAccount("gpt"), "무료");
await assert.rejects(accounts.removeAccount("gpt", "무료"), /기본 계정입니다/);
await assert.rejects(accounts.removeAccount("gpt", "기본"), /지울 수 없습니다/);
accounts.setDefaultAccount("gpt", "기본");
await accounts.removeAccount("gpt", "무료");
assert.deepEqual(accounts.gptAccounts(), ["기본"]);
const gptModels = HAS_ENGINES ? await ENGINES.gpt.models("기본") : [];
if (HAS_ENGINES) assert.ok(gptModels?.length && gptModels.every((m) => m.slug && m.efforts.length), "GPT 기본 계정의 모델 목록");
ok(`계정: 이름 확인, GPT 계정 추가·기본값·삭제 규칙, GPT 모델 ${gptModels.length}개`);

// 참고 이미지
const big = path.join(tmp, "big.png");
await sharp({ create: { width: 3000, height: 1700, channels: 4, background: "#f80" } }).png().toFile(big);
fs.mkdirSync(path.join(config.referencesDir, "모음"), { recursive: true });
fs.copyFileSync(big, path.join(config.referencesDir, "ref.png"));
fs.copyFileSync(big, path.join(config.referencesDir, "모음", "ref2.png"));
assert.deepEqual(resolveReferences(["ref.png", path.join("모음", "ref2.png"), big]), [
  path.join(config.referencesDir, "ref.png"),
  path.join(config.referencesDir, "모음", "ref2.png"),
  big,
]);
assert.throws(() => resolveReferences(["없음.png"]), /찾을 수 없습니다/);
assert.throws(() => resolveReferences(["a", "b", "c", "d", "e"]), /최대 4장/);
assert.equal(listReferenceImages().length, 2);
ok("참고 이미지: 파일 이름은 참고이미지 폴더에서 찾음");

// 미리보기
const pv = await makePreview(big);
assert.deepEqual([pv.width, pv.height, Math.max(pv.previewWidth, pv.previewHeight)], [3000, 1700, 1024]);
assert.equal((await sharp(Buffer.from(pv.base64, "base64")).metadata()).format, "jpeg");
ok(`미리보기 ${pv.previewWidth}×${pv.previewHeight} JPEG`);

// 기록
const imgMd = path.join(tmp, "img.md");
writeImageRecord(imgMd, {
  baseName: "img",
  createdAt: new Date(),
  durationMs: 61234,
  engineLabel: "Gemini (Antigravity)",
  model: "gemini-4-neon-high",
  effort: "high",
  prompt: "프롬프트 안에 ``` 백틱",
  enginePrompt: "지시",
  references: ["C:\\ref.png"],
  saved: [{ path: "C:\\x\\img.png", width: 10, height: 20 }],
  sessionId: "abc",
  messages: ["완성했습니다."],
  usageText: "토큰: 입력 1 (캐시 0), 출력 2",
  versions: "AI 브리지 2.0.0",
});
const imgText = fs.readFileSync(imgMd, "utf8");
assert.match(imgText, /엔진: Gemini \(Antigravity\) · 모델 gemini-4-neon-high · 추론 high/);
assert.match(imgText, /````text\n프롬프트 안에 ``` 백틱\n````/);
const ansMd = path.join(tmp, "ans.md");
writeAnswerRecord(ansMd, {
  title: "질문",
  createdAt: new Date(),
  question: "Q",
  answers: [
    { engineLabel: "GPT (Codex)", effort: "high", durationMs: 1000, usageText: "토큰 1", answer: "답 A" },
    { engineLabel: "Gemini (Antigravity)", effort: "high", error: "로그인 필요" },
  ],
});
appendReport(ansMd, "비교 결과");
const ansText = fs.readFileSync(ansMd, "utf8");
assert.match(ansText, /## GPT \(Codex\)[\s\S]*답 A[\s\S]*## Gemini \(Antigravity\)[\s\S]*> 실패: 로그인 필요[\s\S]*## Claude 비교 보고서\n\n비교 결과/);
ok("기록 md: 이미지(엔진·모델), 질문답변(엔진별 답·실패), 비교 보고서 붙이기");

// 시각 기록과 결과 반환 시각 채우기
const { markReturned } = await import("../server/record.js");
const t0 = new Date(2026, 10, 29, 17, 43, 12);
const timedMd = path.join(tmp, "timed.md");
writeImageRecord(timedMd, {
  baseName: "timed", createdAt: t0, durationMs: 1000, engineLabel: "GPT (Codex)", effort: "high", prompt: "p", enginePrompt: "p",
  references: [], saved: [{ path: path.join(tmp, "timed.png"), width: 1, height: 1, smalls: [{ path: path.join(tmp, "timed_32px.png") }] }], messages: [],
  timing: { requestedAt: t0, engineStart: new Date(t0.getTime() + 2000), engineEnd: new Date(t0.getTime() + 62000) },
});
markReturned(timedMd, t0, new Date(t0.getTime() + 70000));
markReturned(timedMd, t0, new Date(t0.getTime() + 99000));
const timed = fs.readFileSync(timedMd, "utf8");
assert.ok(
  timed.includes(
    "- 요청 받음: 17:43:12\n- 엔진 시작: 17:43:14 (+2.0초)\n- 엔진 끝: 17:44:14 (+60.0초)\n- 결과 반환: 17:44:22 (요청부터 70.0초)",
  ),
  timed,
);
assert.ok(timed.includes("작은 사본: timed_32px.png"));
ok("기록 md: 시각 네 개(요청·엔진 시작·엔진 끝·결과 반환), 반환 시각은 한 번만");

// 도착하는 대로: 빠른 답 먼저, 느린 답은 get_job으로, 모두 오면 마지막 정리
const reg = await import("../server/jobs/registry.js");
const { newsResponse } = await import("../server/tools/results.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const answer = (id, name, text) => ({ engineId: id, engineName: name, engineLabel: name, effort: "low", answer: text, durationMs: 1000 });
let releaseSlow;
const two = reg.startJob(
  "ask",
  "두 엔진 질문",
  [
    { key: "gpt", label: "GPT 답", run: async () => { await sleep(20); return answer("gpt", "GPT", "빠른 답"); } },
    { key: "gemini", label: "Gemini 답", run: () => new Promise((r) => (releaseSlow = () => r(answer("gemini", "Gemini", "느린 답")))) },
  ],
  async () => ({ mdPath: path.join(tmp, "없는기록.md") }),
);
assert.equal(await reg.waitForNews(two, 2000), true);
let res = (await newsResponse(two)).content.map((c) => c.text).join("\n");
assert.match(res, /GPT 답 도착[\s\S]*빠른 답/);
assert.doesNotMatch(res, /느린 답/);
assert.match(res, new RegExp(`아직 기다리는 중: Gemini 답[\\s\\S]*get_job \\(job_id: "${two.id}"\\)`));
assert.equal(await reg.waitForNews(two, 50), false, "새 결과가 없으면 기다리다 시간만 지남");
assert.match((await newsResponse(two)).content.map((c) => c.text).join("\n"), /아직 진행 중/);
releaseSlow();
assert.equal(await reg.waitForNews(two, 2000), true);
res = (await newsResponse(two)).content.map((c) => c.text).join("\n");
assert.match(res, /Gemini 답 도착[\s\S]*느린 답[\s\S]*모든 답 도착[\s\S]*save_ai_report/);
assert.doesNotMatch(res, /빠른 답/, "이미 보여 준 답은 다시 안 나옴");
assert.equal(reg.getJob(two.id), two);
const bad = reg.startJob("image", "실패", [{ key: "gpt", label: "GPT 그림", run: async () => { throw Object.assign(new Error("boom"), { kind: "quota" }); } }]);
await reg.waitForNews(bad, 2000);
const badRes = await newsResponse(bad);
assert.equal(badRes.isError, true);
assert.match(badRes.content[0].text, /GPT 그림 실패[\s\S]*사용 한도 초과/);
assert.doesNotMatch(badRes.content.map((c) => c.text ?? "").join("\n"), /첨부/, "그림이 없으면 첨부 안내도 없음");
const { ATTACH_NOTE, REPORT_NOTE } = await import("../server/tools/results.js");
const fakeImage = reg.startJob("image", "그림", [
  {
    key: "gpt",
    label: "GPT 그림",
    run: async () => ({
      engine: { folder: "GPT", label: "Codex" }, account: "기본", effort: "low", durationMs: 1000,
      timing: { engineStart: 0, engineEnd: 1000 }, mdPath: path.join(tmp, "없는그림.md"),
      saved: [{ path: path.join(tmp, "big.png"), width: 10, height: 10, preview: { base64: "AA==" } }],
      prompt: "노란 개나리 캐릭터\n하늘색 배경, 1:1", usageText: "토큰: 입력 1200 (캐시 0), 출력 340",
    }),
  },
  {
    key: "gemini",
    label: "Gemini 그림",
    run: async () => ({
      engine: { folder: "Gemini", label: "Antigravity" }, account: "기본", effort: "low", durationMs: 1000,
      timing: { engineStart: 0, engineEnd: 1000 }, mdPath: path.join(tmp, "없는그림2.md"),
      saved: [{ path: path.join(tmp, "big2.png"), width: 10, height: 10, preview: { base64: "AA==" } }],
      prompt: "노란 개나리 캐릭터\n하늘색 배경, 1:1", usageText: null,
    }),
  },
]);
await reg.waitForNews(fakeImage, 2000);
await sleep(100); // 두 그림이 모두 도착하게
const imageRes = (await newsResponse(fakeImage)).content.map((c) => c.text ?? "").join("\n");
assert.ok(imageRes.includes(ATTACH_NOTE), "그림을 받으면 첨부해서 보여 주라는 안내");
assert.ok(imageRes.includes(REPORT_NOTE), "프롬프트와 토큰을 함께 알리라는 안내");
assert.ok(imageRes.includes("프롬프트 (엔진에 그대로 넣은 것):\n노란 개나리 캐릭터\n하늘색 배경, 1:1"), "넣은 프롬프트가 그대로 실려야 함");
assert.ok(imageRes.includes("토큰: 입력 1200 (캐시 0), 출력 340"), "엔진이 알려 준 토큰");
assert.ok(imageRes.includes("토큰: 엔진이 알려 주지 않았습니다"), "토큰을 모르면 모른다고 적음");
ok("도착하는 대로: 빠른 답 먼저·느린 답은 이어 받기·모두 오면 보고서 안내·실패 표시");

// 작은 사본
const { saveSmallCopies } = await import("../server/preview.js");
const smalls = await saveSmallCopies(path.join(tmp, "big.png"), [16, 64, 32, 999]);
assert.deepEqual(smalls.map((s) => s.size), [64, 32, 16]);
for (const s of smalls) assert.deepEqual([(await sharp(s.path).metadata()).width, path.basename(s.path)], [s.size, `big_${s.size}px.png`]);
ok("작은 사본: 64·32·16px, 이상한 크기는 무시");

// 실행: 같은 엔진도 기다리지 않고 동시에, 설치·업데이트(혼자 하는 일)만 끝나길 기다림
const order = [];
const job = (key, ms, name) =>
  track(key, async () => {
    order.push(`${name}+`);
    await sleep(ms);
    order.push(`${name}-`);
  });
const runs = [job("gpt", 40, "g1"), job("gpt", 5, "g2"), job("gemini", 5, "m1")];
assert.equal(isIdle(), false);
const upd = exclusive("gpt", async () => order.push("update"));
const after = job("gpt", 1, "g3");
await Promise.all([...runs, upd, after]);
assert.equal(isIdle(), true);
assert.ok(order.indexOf("g2+") < order.indexOf("g1-"), "같은 엔진도 동시에");
assert.ok(order.indexOf("update") > order.indexOf("g1-") && order.indexOf("update") > order.indexOf("g2-"), "업데이트는 돌던 작업이 끝난 뒤");
assert.ok(order.indexOf("g3+") > order.indexOf("update"), "업데이트 중 들어온 작업은 그 뒤에");
ok("실행: 같은 엔진도 동시에, 설치·업데이트만 혼자");

// 알림
addNotice("알림 1");
addNotice("알림 2");
assert.deepEqual(takeNotices(), ["알림 1", "알림 2"]);
assert.deepEqual(takeNotices(), []);
ok("알림: 쌓았다가 다음 응답에 한 번만");

// 시작 전 점검: 엔진이 없거나 로그인이 안 됐으면 시작하지 않고, 사용자에게 물어볼 한 문장을 준다
const needs = (...list) => Object.fromEntries(list.map(([id, need, account = "기본"]) => [id, { need, account }]));
for (const [kind, ids, need, sentence] of [
  ["image", ["gpt"], needs(["gpt", "install"]), "GPT로 그리려면 엔진을 먼저 설치해야 해요 (약 190MB, 1~3분). 설치할까요?"],
  ["image", ["gemini"], needs(["gemini", "install"]), "Gemini로 그리려면 엔진을 먼저 설치해야 해요 (약 240MB, 1~3분). 설치할까요?"],
  [
    "image",
    ["gpt", "gemini"],
    needs(["gpt", "install"], ["gemini", "install"]),
    "GPT와 Gemini로 그리려면 두 엔진을 먼저 설치해야 해요 (GPT 약 190MB, Gemini 약 240MB, 몇 분 걸려요). 설치할까요?",
  ],
  [
    "ask",
    ["gpt", "gemini"],
    needs(["gemini", "install"]),
    "Gemini에게도 물어보려면 엔진을 먼저 설치해야 해요 (약 240MB, 1~3분). 설치할까요? (설치 없이 GPT만 쓸 수도 있어요.)",
  ],
  ["image", ["gpt"], needs(["gpt", "login"]), "GPT로 그리려면 ChatGPT 계정으로 로그인해야 해요. 브라우저에 로그인 창을 열까요?"],
  [
    "ask",
    ["gpt", "gemini"],
    needs(["gpt", "login"], ["gemini", "login"]),
    "GPT와 Gemini에게 물어보려면 ChatGPT 계정과 Google 계정으로 각각 로그인해야 해요. 브라우저에 로그인 창을 열까요?",
  ],
  [
    "image",
    ["gpt", "gemini"],
    needs(["gemini", "login", "무료"]),
    'Gemini로도 그리려면 Google 계정("무료")으로 로그인해야 해요. 브라우저에 로그인 창을 열까요? (로그인 없이 GPT만 쓸 수도 있어요.)',
  ],
  [
    "image",
    ["gpt", "gemini"],
    needs(["gpt", "login"], ["gemini", "install"]),
    "GPT는 ChatGPT 계정 로그인이, Gemini는 엔진 설치(약 240MB, 1~3분)가 먼저 필요해요. 진행할까요?",
  ],
]) assert.equal(setupSentence(kind, ids, need), sentence);

const engineStates = { gpt: "ok", gemini: "ok" };
const asked = [];
const fakeCheck = async (id, account) => {
  asked.push(`${id}:${account}`);
  return engineStates[id];
};
assert.equal(await preflight("ask", ["gpt", "gemini"], () => undefined, fakeCheck), null, "모두 준비됐으면 그냥 진행");
engineStates.gemini = "login";
let setup = await preflight("ask", ["gpt", "gemini"], (id) => (id === "gemini" ? "무료" : undefined), fakeCheck);
assert.ok(asked.includes("gemini:무료"), "사용자가 말한 계정으로 확인해야 함");
assert.ok(setup.startsWith("[로그인 필요] 이 PC에서 아직 안 된 것이 있어 시작하지 않았습니다: Gemini (Antigravity) 로그인."), setup);
assert.ok(setup.includes("한 문장으로만 물어보세요"));
assert.ok(setup.includes('1. ai_setup (engine: gemini, action: login, account: "무료")'), setup);
assert.ok(setup.includes("2. 같은 요청을 그대로 다시 실행"));
assert.ok(!setup.includes("engine: gpt"), "준비된 엔진은 건드리라고 하지 않음");
engineStates.gpt = "install";
setup = await preflight("image", ["gpt", "gemini"], () => undefined, fakeCheck);
assert.ok(setup.startsWith("[준비 필요]") && setup.includes("GPT (Codex) 엔진 설치, Gemini (Antigravity) 로그인."), setup);
const stepLines = setup.split("\n").filter((l) => /^\d\. /.test(l));
assert.equal(stepLines.length, 3);
assert.ok(stepLines[0].startsWith("1. ai_setup (engine: gpt, action: install)"));
assert.ok(stepLines[1].startsWith("2. ai_setup (engine: gemini, action: login)"));
assert.ok(stepLines[2].startsWith("3. 같은 요청"));
assert.ok(setupNotice("image", ["gpt"], needs(["gpt", "install"])).startsWith("[설치 필요]"));
const broken = async () => {
  throw new Error("확인 실패");
};
assert.equal(await preflight("image", ["gpt"], () => undefined, broken), null, "확인 자체가 실패하면 막지 않음");
ok("시작 전 점검: 설치·로그인이 안 됐으면 시작하지 않고 물어볼 한 문장을 안내");

// MCP 서버
const launcher = process.argv[2] ?? path.join(root, "launcher", "index.js");
async function connect(extraEnv = {}) {
  const client = new Client({ name: "offline-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [launcher], env: { ...process.env, ...extraEnv }, stderr: "ignore" }),
  );
  return client;
}
let client = await connect();
const { tools } = await client.listTools();
assert.deepEqual(
  tools.map((t) => t.name).sort(),
  ["ai_setup", "ai_status", "ask_ai", "generate_image", "get_job", "list_reference_images", "save_ai_report", "save_clipboard_image"],
);
const gen = tools.find((t) => t.name === "generate_image");
assert.deepEqual(gen.inputSchema.properties.engine.enum, ["gpt", "gemini"]);
assert.deepEqual(gen.inputSchema.properties.effort.enum, ["low", "medium", "high", "xhigh", "max", "ultra"]);
assert.equal(gen.inputSchema.properties.account.type, "string");
assert.deepEqual(gen.inputSchema.properties.engines.items.enum, ["gpt", "gemini"]);
assert.equal(gen.inputSchema.properties.icon_sizes.type, "array");
// 프롬프트 안내: Claude가 제 해석을 덧붙이지 않고 사용자의 말을 원문에 가깝게 넘기게 한다
assert.match(gen.description, /사용자가 한 말을 될 수 있는 대로 원문 그대로 넣는다/);
assert.match(gen.description, /사용자가 말하지 않은 장면·스타일·구도·색·분위기·화질 표현을 보태지 않는다/);
assert.doesNotMatch(gen.description, /프롬프트 안에 모두 적을 것/, "장면·스타일을 채워 넣으라던 옛 안내가 남아 있으면 안 됨");
assert.match(gen.inputSchema.properties.prompt.description, /원문에 가깝게/);
ok("서버 연결·도구 8개·엔진 선택·작업 번호 입력·프롬프트는 원문에 가깝게");

const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content.map((c) => c.text ?? "").join("\n");
assert.match(await call("list_reference_images"), /ref\.png/);
const missing = await client.callTool({ name: "generate_image", arguments: { prompt: "x", reference_paths: ["없는파일.png"] } });
if (HAS_ENGINES) {
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /참고 이미지를 찾을 수 없습니다/);
} else {
  // 엔진이 없는 PC: 시작하기 전에 알아채고, 실패가 아니라 "설치할까요?"로 묻게 한다 (작업을 만들지 않는다)
  assert.notEqual(missing.isError, true);
  assert.ok(missing.content[0].text.startsWith("[설치 필요]"), missing.content[0].text);
  assert.ok(missing.content[0].text.includes('"GPT로 그리려면 엔진을 먼저 설치해야 해요 (약 190MB, 1~3분). 설치할까요?"'), missing.content[0].text);
  assert.doesNotMatch(missing.content[0].text, /작업 번호/);
  const countAnswers = () => (fs.existsSync(config.answersDir) ? fs.readdirSync(config.answersDir).length : 0);
  const answersBefore = countAnswers();
  const askMissing = await call("ask_ai", { question: "x" });
  assert.ok(askMissing.includes('"GPT와 Gemini에게 물어보려면 두 엔진을 먼저 설치해야 해요 (GPT 약 190MB, Gemini 약 240MB, 몇 분 걸려요). 설치할까요?"'), askMissing);
  assert.equal(countAnswers(), answersBefore, "질문을 보내지 않았으니 기록도 생기면 안 됨");
}
const badReport = await client.callTool({ name: "save_ai_report", arguments: { record_path: imgMd, report: "x" } });
assert.equal(badReport.isError, true);
ok("참고 이미지 목록, 없는 참고 이미지 거절, 보고서는 질문답변 폴더에만");

const st = await call("ai_status");
for (const line of [
  `기능 버전: ${config.version}`,
  "■ GPT (Codex)",
  "■ Gemini (Antigravity)",
  ...(HAS_ENGINES ? ["· 기본 ★: 로그인됨"] : ["설치 안 됨"]),
  "업데이트 받는 곳: https://github.com/saeoh-s5/ai-bridge/releases",
  "자동 업데이트: 꺼짐",
]) assert.ok(st.includes(line), `상태에 "${line}"가 있어야 함\n${st}`);
console.log(st.split("\n").map((l) => "      " + l).join("\n"));
ok("상태 도구: 두 엔진 버전·로그인·모델·폴더");
await client.close();

client = await connect({ AI_BRIDGE_ASK: "false" });
assert.deepEqual(
  (await client.listTools()).tools.map((t) => t.name).sort(),
  ["ai_setup", "ai_status", "generate_image", "get_job", "list_reference_images", "save_clipboard_image"],
);
await client.close();
client = await connect({ AI_BRIDGE_IMAGE: "false" });
assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), ["ai_setup", "ai_status", "ask_ai", "get_job", "save_ai_report"]);
await client.close();
ok("설정에서 끈 기능의 도구는 보이지 않음");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n오프라인 시험 ${passed}개 모두 통과`);
