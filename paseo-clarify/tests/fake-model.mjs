/** 실제 모델 대신 정해진 규칙으로 답합니다. ‘햇’만 고치고, ‘2번’은 앞 대화에서 ‘2. …’로 시작하는 줄을 찾습니다. */
export function reply(content) {
  const words = /<words>\n([\s\S]*)\n<\/words>/.exec(content)?.[1];
  if (words) {
    const context = /<context>\n([\s\S]*)\n<\/context>/.exec(content)[1];
    const nameOf = (word) => new RegExp(`^${Number.parseInt(word, 10)}\\. (.+)$`, "m").exec(context)?.[1] ?? "모름";
    return words
      .split("\n")
      .map((word) => `${word} = ${nameOf(word)}`)
      .join("\n");
  }
  const draft = /<draft>([\s\S]*)<\/draft>/.exec(content)?.[1];
  return draft === undefined ? "" : `<fixed>${draft.replaceAll("햇", "했")}</fixed>`;
}
