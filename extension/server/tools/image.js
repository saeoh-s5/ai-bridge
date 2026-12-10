// 도구 generate_image: GPT(Codex)·Gemini(Antigravity)로 이미지 생성. 여러 엔진이면 동시에 시작하고 먼저 완성된 것부터 돌려준다.
import path from "node:path";
import { z } from "zod";
import { config, EFFORT_LEVELS, ENGINE_IDS } from "../config.js";
import { scheduleCliUpdates } from "../cli-updater.js";
import { getEngine } from "../engines/index.js";
import { generateImage } from "../jobs/image.js";
import { startJob, waitForNews } from "../jobs/registry.js";
import { track } from "../queue.js";
import { preflight } from "./preflight.js";
import { WAIT_NOTE, newsResponse } from "./results.js";
import { errorResponse, startHeartbeat, text } from "./respond.js";

const DESCRIPTION = `이미지를 생성해 PC에 저장하고 대화용 미리보기를 돌려준다. 사용자의 구독 로그인을 쓰며 API 키는 쓰지 않는다.
- engine: "gpt" = ChatGPT 유료 구독의 Codex(GPT 이미지), "gemini" = Google 계정의 Antigravity(Nano Banana 2, 무료 계정도 가능).
  사용자가 "GPT로"/"제미나이로"라고 하면 그 엔진, "둘 다로"라고 하면 engines: ["gpt","gemini"], 말이 없으면 생략(설정 기본값 ${config.defaultEngine}).
  지시를 정확히 따라야 하는 작업(색·개수·겹침 순서 지정)은 GPT가 더 잘 따른다. Gemini는 2~4배 느리다.
- 시작하기 전에 엔진이 설치·로그인되어 있는지 먼저 본다. 안 되어 있으면 시작하지 않고 "[설치 필요]"·"[로그인 필요]"로 답한다. 그 답에 적힌 한 문장으로만 사용자에게 묻고, 좋다고 하면 답에 적힌 순서(ai_setup install·login)대로 한 뒤 같은 요청을 다시 한다.
- ${WAIT_NOTE}
- 결과를 사용자에게 처음 알릴 때는 엔진에 넣은 프롬프트 전문과 엔진마다 쓴 토큰을 함께 적는다 (결과의 '프롬프트'·'토큰:' 줄 그대로).
- 받은 그림은 도구 결과 안에만 보여 모바일 앱에서는 안 보인다 → 파일 첨부 도구(SendUserFile, present_files 등)가 있으면 저장된 파일을 답장에 첨부해 보여 준다.
- prompt에는 사용자가 한 말을 될 수 있는 대로 원문 그대로 넣는다. 고치지 않고 그대로 엔진에 넘어간다.
  · 사용자가 말하지 않은 장면·스타일·구도·색·분위기·화질 표현을 보태지 않는다. 요약·번역·문장 다듬기도 하지 않는다.
  · 빼는 것은 다른 칸으로 넘기는 말뿐이다 (엔진·계정·모델·파일 이름·저장 위치).
  · 사용자가 말한 화면비(예: 16:9, 1:1, 세로 9:16)·글자 내용은 따로 넘기는 칸이 없으니 프롬프트에 빠짐없이 들어가야 한다. 말하지 않았으면 넣지 않는다.
  · 엔진은 대화를 보지 못한다. "아까 그거 파란색으로"처럼 앞 내용을 가리키면, 가리키는 프롬프트나 사용자의 설명을 그대로 옮겨 오고 바뀐 부분만 반영한다.
  · 사용자가 "프롬프트 다듬어 줘", "알아서 자세하게", "영어로 바꿔서"처럼 원할 때만 고쳐 쓴다.
- 기본은 한 번만 그리고 다시 고쳐 그리지 않는다. 사용자가 "마음에 들 때까지 다듬어 줘"처럼 원할 때만 allow_redraw: true.
- 결과는 ${path.join(config.imagesDir, "<GPT|Gemini>")} 폴더에 원본과 같은 이름의 .md 기록(프롬프트·시각·토큰)으로 남는다. 같은 이름이 있으면 _v02, _v03….
- 아이콘·로고 작업이면 icon_sizes: [64, 32, 16]으로 작은 사본을 함께 저장·표시해 작은 크기에서 읽히는지 확인할 수 있다.
- 대화에서 중단해도 이미 시작된 생성은 끝까지 진행돼 결과 폴더에 저장된다.
- 참고 이미지: reference_paths에 PC의 절대 경로나, 참고이미지 폴더(${config.referencesDir}) 안의 파일 이름(최대 ${config.maxReferences}장).
  · 이전 결과물은 저장 경로를 그대로 넣는다.
  · 대화에 붙인 이미지가 PC 파일 경로로 보이면(예: "[Image: source: 경로]") 그 경로를 그대로 넣는다.
  · 대화 첨부가 PC 밖(클라우드 작업 공간)에 있으면, 파일을 쓸 수 있는 도구로 참고이미지 폴더에 복사한 뒤 파일 이름만 넣는다.
  · 어느 쪽도 안 되면 save_clipboard_image(사용자가 이미지를 복사해 둔 경우)를 쓴다.
- 사용자가 모델·추론 강도를 말하면 model, effort로 넘긴다 (모델 목록과 모델별 추론 강도는 ai_status). 빠르게 훑는 용도면 effort: low.
- 사용자가 "무료 계정으로"처럼 계정을 말하면 account로 넘긴다 (계정 목록은 ai_status). 없는 계정이면 ai_setup login으로 추가를 안내.`;

export function registerImageTools(server) {
  server.registerTool(
    "generate_image",
    {
      title: "이미지 생성 (GPT·Gemini)",
      description: DESCRIPTION,
      inputSchema: {
        prompt: z.string().min(1).describe("이미지 생성 프롬프트. 사용자의 요청을 원문에 가깝게 넣는다(사용자가 원할 때만 다듬는다). 그대로 엔진에 전달된다."),
        engine: z.enum(ENGINE_IDS).optional().describe(`gpt 또는 gemini. 생략하면 ${config.defaultEngine}`),
        engines: z.array(z.enum(ENGINE_IDS)).min(1).optional().describe('여러 엔진으로 동시에: ["gpt","gemini"]. 주면 engine 대신 쓴다'),
        filename: z.string().optional().describe("저장 파일 이름(확장자 없이). 생략하면 gpt_/gemini_YYYYMMDD_HHMMSS"),
        folder: z.string().optional().describe("저장 폴더 절대 경로. 생략하면 이미지\\<엔진>"),
        reference_paths: z.array(z.string()).max(config.maxReferences).optional().describe("참고 이미지: PC 절대 경로 또는 참고이미지 폴더 안의 파일 이름"),
        model: z.string().optional().describe("엔진 모델 (한 엔진일 때. 생략하면 설정값 또는 계정 기본)"),
        effort: z.enum(EFFORT_LEVELS).optional().describe("추론 강도 (생략하면 엔진별 설정값). 모델마다 받는 값이 다르다(ai_status). Gemini는 ultra를 max로 쓴다"),
        account: z.string().optional().describe("쓸 계정 이름 (ai_status의 계정 목록, 예: \"무료\"). 생략하면 그 엔진의 기본 계정"),
        allow_redraw: z.boolean().optional().describe("true면 엔진이 결과를 검토하고 다시 그릴 수 있다(시간·사용량 증가). 기본 false"),
        icon_sizes: z.array(z.number().int().min(8).max(512)).max(6).optional().describe("작은 사본 크기(px). 예: [64, 32, 16]"),
        timeout_sec: z.number().min(30).max(1800).optional().describe(`엔진 제한 시간(초). 생략하면 설정값 ${config.imageTimeoutMs / 1000}`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, extra) => {
      const ids = [...new Set(args.engines?.length ? args.engines : [args.engine ?? config.defaultEngine])];
      // 시작하기 전에: 쓰려는 엔진이 설치·로그인돼 있지 않으면 그리지 않고, 무엇을 할지부터 묻게 한다
      try {
        const notice = await preflight("image", ids, () => args.account);
        if (notice) return text(notice);
      } catch (err) {
        return errorResponse(err);
      }
      const multi = ids.length > 1;
      const requestedAt = new Date();
      const job = startJob(
        "image",
        `이미지(${ids.join("·")}) · ${args.prompt.slice(0, 40)}`,
        ids.map((id) => ({
          key: id,
          label: `${getEngine(id).folder} 그림`,
          run: async () => {
            try {
              // 여러 엔진이면 모델 이름은 엔진마다 달라서 넘기지 않는다 (엔진별 설정값을 씀)
              return await track(id, () => generateImage({ ...args, model: multi ? undefined : args.model, engine: id, requestedAt }));
            } finally {
              scheduleCliUpdates();
            }
          },
        })),
      );
      const stop = startHeartbeat(extra, "생성 중");
      try {
        await waitForNews(job, config.responseWaitMs);
        return await newsResponse(job);
      } finally {
        stop();
      }
    },
  );
}
