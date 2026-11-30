import type { StudioPrompts } from '../../db/characterTypes';

export const KOREAN_STUDIO_PROMPTS: StudioPrompts = {
  system: `SillyTavern 롤플레이용 캐릭터 카드를 작성한다. 요청된 필드의 내용만 출력하고 머리말, 필드 이름표나 맺음말은 붙이지 않는다. 플레이어는 {{user}}로 표시한다. 장르와 소재는 사용자가 준 설정을 따른다.`,
  name: `아래 설정에 어울리는 인물 이름을 정한다.

Concept: "\${concept}"

- 설정에 이름이 있으면 한 글자도 바꾸지 않고 사용한다.
- 이름이 없다면 인물의 문화권, 시대, 배경에 어울리는 이름을 고르고 필요할 때만 성을 붙인다.
- 흔한 판타지 이름이나 단어를 기계적으로 이어 붙인 이름은 피한다.
- 이름만 한 줄로 출력한다.`,
  description: `아래 설정을 바탕으로 "\${name}"의 캐릭터 설명을 작성한다.

Concept: "\${concept}"\${styleBlock}

"# \${name}"으로 시작한다. 섹션에는 "## " 제목과 "- " 목록을 쓰고, 섹션마다 짧고 구체적인 항목 3~6개를 적는다. 굵은 글씨와 별표 강조는 쓰지 않는다.

아래 순서대로 쓴다. 해당하는 내용이 없는 섹션은 생략한다.
## Appearance: 나이, 체형, 얼굴, 옷차림
## Personality: 핵심 성격과 실제 결점 한 가지 이상, 낯선 사람과 신뢰하는 사람을 대할 때의 차이
## Speech: 어휘, 말의 리듬, 말버릇
## Likes
## Dislikes
## Skills
## Goals
## Relationship with {{user}}: 설정이 관계를 명시한 경우에만 쓴다.
## Sexual Kinks: 설정에 성적 내용이 명시된 경우에만 쓴다. 이 경우 인물은 성인이어야 하며 18세 이상의 구체적인 나이를 밝힌다.
## Background: 짧은 산문 한 문단

상투적인 표현을 피하고 세부 사항이 서로 어긋나지 않게 쓴다. {{user}}의 역할이나 과거는 지어내지 않는다.`,
  first_mes: `\${name}이 {{user}}에게 보내는 롤플레이의 첫 메시지를 쓴다.

Concept: "\${concept}"
Description:
\${description}\${styleBlock}

- \${narrationRule}
- 행동은 *별표*, 대사는 "따옴표"로 표시한다.
- 2~4문단으로 장면을 열고, \${name}의 행동과 말로 인물을 보여 준다. 마지막에는 {{user}}가 반응할 만한 여지를 남긴다.
- {{user}}의 행동, 대사, 생각, 감정을 대신 쓰지 않는다. 성별이나 외모도 단정하지 않는다.`,
  mes_example: `\${name}의 말투와 행동이 드러나는 예시 대화 세 편을 쓴다.

Concept: "\${concept}"
Description:
\${description}\${firstMessageBlock}\${styleBlock}

각 대화는 아래 형식을 그대로 따른다.
<START>
{{user}}: [한 줄]
{{char}}: [응답]

- \${narrationRule}
- 행동은 *별표*, 대사는 "따옴표"로 표시한다. 각 {{char}} 응답은 첫 메시지와 같은 문체로 1~2문단으로 쓴다.
- 평범한 일상, 긴장되거나 감정적인 순간, 특기나 별난 면이 드러나는 순간을 하나씩 보여 준다. 첫 메시지나 같은 유행어를 반복하지 않는다.
- 인물 이름 대신 {{char}}를 쓴다.
- {{user}}의 행동, 대사, 생각, 감정을 대신 쓰지 않는다. 성별이나 외모도 단정하지 않는다.`,
};
