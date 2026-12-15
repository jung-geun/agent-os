/* Import-free so the agentos CLI can show it too. */
/** Why a secret is not a settings row, shown next to its state (CLI/TUI list, `get`, the web). */
export const secretNotes:Record<string,string>={
 'discord.token':'웹 콘솔 Discord 설정에서만 입력 (채팅으로 오가면 대화 기록에 남음)',
 'telegram.token':'웹 콘솔 Telegram 설정에서만 입력 (채팅으로 오가면 대화 기록에 남음)',
 'slack.botToken':'웹 콘솔 Slack 설정에서만 입력 (채팅으로 오가면 대화 기록에 남음)',
 'slack.appToken':'웹 콘솔 Slack 설정에서만 입력 (채팅으로 오가면 대화 기록에 남음)',
 'models.credentials':'웹 콘솔 모델 연결 또는 `agentos model add --key-file`로만 추가',
 'hooks.token':'웹 콘솔 웹훅 설정에서만 만들고 폐기 (만들 때 한 번만 보이며 채팅으로 오가면 대화 기록에 남음)',
 'owner.password':'웹 콘솔 계정 또는 `agentos auth reset`로만 (채팅 경로 금지: 계정 탈취 방지)',
};
export const secretNote=(key:string):string=>{const note=secretNotes[key]??(key.startsWith('web.search.')?'웹 콘솔 웹 검색 설정에서만 입력':'');return note?' — '+note:'';};
