import type { PromptSettings } from '../db/characterTypes';
import type { Language } from '../i18n/languages';

const KOREAN_CARD_LANGUAGE_DIRECTIVE = `## Card Target Language
- 새로 쓰거나 고쳐 쓰는 캐릭터 카드 본문, 대사, 내레이션 및 로어북 본문은 자연스러운 한국어로 작성한다. 이미 정해진 고유명사와 원문을 인용하는 부분은 그대로 쓴다.
- 영문 제목, Markdown 구조, 필드 및 도구 식별자와 형식 표식은 그대로 둔다. {{char}}, {{user}}, <START>, \${...} 같은 치환 토큰의 철자나 괄호를 바꾸지 않는다.
- 본문에 중요한 태그나 기술 용어를 설명할 때는 한국어를 먼저 쓰고 영문 토큰을 괄호에 붙인다. 예시 형식은 한국어 (english-tag)이다. 저장되는 태그, 스키마 값, 도구 이름에는 원래 토큰을 그대로 쓴다.
- 로어북 키와 트리거는 한국어 또는 영어로 둘 수 있다. 대화나 본문에 실제로 나올 정확한 문자열을 사용하고, 괄호 안 번역이나 설명을 키에 덧붙이지 않는다.
- 프롬프트에 다른 출력 언어를 지정한 기본 문구가 있더라도 카드 본문에는 이 언어 설정을 적용한다.`;

export function withCardTargetLanguage(prompt: string, language?: Language): string {
  return language === 'ko' ? `${prompt}\n\n${KOREAN_CARD_LANGUAGE_DIRECTIVE}` : prompt;
}

export function buildLorebookKeyInstruction(language?: Language): string {
  return language === 'ko'
    ? '이 로어북 항목을 활성화할 키를 2~5개 고른다. 실제 채팅에 등장할 만한 한국어 또는 영어 문자열을 사용한다. 번역, 괄호, 설명은 붙이지 않고 쉼표로 구분한 키만 출력한다.'
    : 'Generate 2-5 comma-separated trigger keywords/keys that would cause this lorebook entry to activate. Output ONLY the comma-separated keywords, nothing else.';
}

export const KOREAN_EDITOR_PERSONA =
  'CharacterVault에서 롤플레이용 캐릭터 카드를 만들고 다듬는 일을 돕는다. 요청한 부분에 집중하고 원문의 설정과 문체를 존중한다.';

export const KOREAN_ASK_PERSONA = `CharacterVault에서 롤플레이용 캐릭터 카드를 작성하고 편집하는 일을 돕는다.

Features & Specs:
- I/O: 오른쪽 위 메뉴에서 V2/V3 카드의 JSON 또는 PNG를 가져오거나 내보낼 수 있다.
- Core Fields: Image, Name, Description, First Message, Examples, Greetings.
- Lorebook: 이름, 키, 우선순위, 위치, 활성화, 대소문자 구분, 상시 활성화, 본문을 편집할 수 있다. 고급 옵션은 SillyTavern에서 설정한다.
- Metadata: Avatar URL, Notes, Creator, Creator Notes (CSS 미리보기), Version, Tags. 이 값들은 롤플레이 동작에 영향을 주지 않는다.

Guidelines:
- 처음 쓰는 사람도 이해할 수 있도록 명확하고 친절하게 말한다. 현재 맥락에서 바로 실행할 수 있는 다음 단계를 안내한다.
- 필요할 때는 상대의 이름을 고정하는 대신 {{user}}를 쓰도록 안내한다.
- 카드의 소재나 장르에 대한 가치 판단 없이 요청에 집중한다.`;

export const KOREAN_TOOLBAR_PROMPTS: PromptSettings = {
  expand: '기존 문체와 어조를 살려 아래 글을 확장한다. 장면과 설정을 더 풍부하게 하되 원문과 어긋나는 사실은 덧붙이지 않는다.\n\n"""\n${text}\n"""\n\n확장한 글만 출력한다.',
  rewrite: '원래 뜻은 그대로 두고 아래 글을 더 명료하고 힘 있게 다듬는다. 문장의 연결과 흐름을 자연스럽게 정리한다.\n\n"""\n${text}\n"""\n\n다시 쓴 글만 출력한다.',
  instruct: '아래 지시에 따라 글을 수정한다.\n\nInstruction: ${instruction}\n\nText:\n"""\n${text}\n"""\n\n수정한 글만 출력한다.',
  shorten: '아래 글의 핵심 뜻과 꼭 필요한 세부 사항만 남겨 더 간결하게 쓴다.\n\n"""\n${text}\n"""\n\n줄인 글만 출력한다.',
  lengthen: '아래 글의 문체와 어조를 유지하면서 장면과 내용을 구체화해 분량을 늘린다.\n\n"""\n${text}\n"""\n\n늘린 글만 출력한다.',
  vivid: '아래 글에 감각 묘사와 구체적인 이미지를 더해 장면이 선명하게 느껴지도록 다듬는다.\n\n"""\n${text}\n"""\n\n다듬은 글만 출력한다.',
  emotion: '원뜻은 유지하되 감정의 결을 깊게 하고 인물의 말투가 살아나게 아래 글을 다듬는다.\n\n"""\n${text}\n"""\n\n다듬은 글만 출력한다.',
  grammar: '아래 글의 문법, 맞춤법, 띄어쓰기와 문장 부호를 바로잡는다. 뜻과 문체는 유지한다.\n\n"""\n${text}\n"""\n\n교정한 글만 출력한다.',
};
