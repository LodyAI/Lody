# language: zh-CN

功能: Session 原地切换 Agent

  @lody @P1 @essence @runtime-simulator @LODY-SWITCH-001
  场景: 用户在已有对话中原地切换 Agent 并隔离敏感历史与操作边界
    假如 用户已在隔离桌面配置两个确定性 Agent Provider 并准备切换会话
    当 用户在第一个 Agent 上完成首轮对话并暂存又撤销会话内切换
    并且 用户原地切换到第二个 Agent 并发送保持中的交接轮次
    那么 旧 Agent 退出，新 Agent 收到脱敏上下文且分界屏蔽旧轮次操作直至完成
