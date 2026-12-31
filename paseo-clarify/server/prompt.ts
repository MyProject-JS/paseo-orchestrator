export interface Example {
  input: string;
  output: string;
}

/** 모델에 한 번 묻는 내용 */
export interface Prompt {
  /** 맡기는 일의 이름. Claude는 일마다 따로 켜 둡니다. */
  task: string;
  system: string;
  /** 첫 예시는 Claude를 미리 데울 때도 씁니다. */
  examples: readonly Example[];
  input: string;
  /** 예상하는 답의 글자 수 */
  answerLength: number;
}
