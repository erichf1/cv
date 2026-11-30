import { DEFAULT_MAX_ACTIONS_PER_TURN } from './runLoop';

export const NATIVE_TOOL_INTRO =
  'Call tools with the provided functions. Do not write tool XML or JSON in the message body.';

export const HISTORY_NOTES_GUIDE =
  'Earlier replies and tool results may include [App note: …] lines. The app adds them to list what that run changed, what the user kept after review, and why a run stopped. Never write them yourself.';

export const MENTIONS_GUIDE =
  'In user messages, @Name points at the field, greeting, or entry with that name, e.g. @Description, @Greeting 2, or @“Harbor” (#4) for entry #4.';

export const AGENT_TOOL_GUIDE = `${NATIVE_TOOL_INTRO}

You may emit up to ${DEFAULT_MAX_ACTIONS_PER_TURN} actions per reply, then wait for tool results. Finish each call with complete JSON arguments before starting the next.

${HISTORY_NOTES_GUIDE}

${MENTIONS_GUIDE}`;

export const KOREAN_AGENT_TOOL_GUIDE = `제공된 함수로 도구를 호출한다. 메시지 본문에 도구 XML이나 JSON을 적지 않는다.

응답 한 번에 최대 ${DEFAULT_MAX_ACTIONS_PER_TURN}개의 작업을 호출한 뒤 결과를 기다린다. 다음 호출을 시작하기 전에 현재 호출의 JSON 인자를 완성한다.

이전 응답이나 도구 결과의 [App note: …] 줄은 변경 내역, 검토 후 남긴 변경 사항, 실행이 끝난 이유를 기록한 것이다. 이 표식을 직접 쓰지 않는다.

사용자 메시지의 @이름은 해당 이름을 가진 필드, 인사말 또는 항목을 가리킨다. 예를 들면 @Description, @Greeting 2, @“Harbor” (#4)이다.`;
