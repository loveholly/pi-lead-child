import { defineMessages } from '@/i18n';

export const workerRouteMessages = defineMessages({
  en: {
    cloud: 'Continue in Cloud', local: 'Resume Locally', release: 'End handoff',
    released: 'Review and save the local checkout before unlocking the original runner. It will remain paused.',
    send: (name: string) => 'Send the Git changes and checkpoint to ' + name + '. Its configured command runs in a new checkout.',
    pause: 'This pauses the current executor. Wait until the destination receives the workspace before disconnecting.',
    busy: 'Another ticket is using this workspace.',
    offline: 'Both workers must be online to move this task.',
    preparing: 'Preparing the checkpoint. Keep this computer connected.',
    ready: 'Uploaded. Waiting for the destination to receive the workspace.',
    executing: 'Workspace received. Waiting for the step to finish.',
    succeeded: 'Step finished. Review the new checkout before merging.',
    failed: 'The step failed. Check the worker log before continuing.',
    retry: 'The operation could not be confirmed. Check the current state before trying again.',
    confirm: 'Confirm', cancel: 'Cancel', pending: 'Please wait…',
  },
  zh: {
    cloud: '在云端继续', local: '回到本地继续', release: '结束接力',
    released: '确认已检查并保存本地副本后，解除原执行器的锁定。原任务仍保持暂停。',
    send: (name: string) => '将 Git 改动和检查点发送给 ' + name + '。目标主机会在独立副本里执行已配置的命令。',
    pause: '这会暂停当前执行器。请等目标主机接收工作区后再断开连接。',
    busy: '另一张工单正在使用这个工作区。',
    offline: '两台执行主机都在线后才可以接力。',
    preparing: '正在准备检查点，请保持本机连接。',
    ready: '已上传，等待目标主机接收工作区。',
    executing: '目标主机已接收工作区，正在等待本次执行结束。',
    succeeded: '本次执行已结束，合并前请检查新副本。',
    failed: '本次执行失败，继续前请检查执行主机日志。',
    retry: '未能确认操作结果，请先核对当前状态再试。',
    confirm: '确认', cancel: '取消', pending: '请稍候…',
  },
});
