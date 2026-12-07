export const examples = [
  {
    id: "web",
    title: "联网查资料",
    description: "查证问题并附上来源",
    prompt: "联网搜索 PostgreSQL 19 的官方发布公告，告诉我发布日期，并附上官方来源。",
  },
  {
    id: "notes",
    title: "整理会议记录",
    description: "提取决定与行动项",
    prompt: "把这份会议记录整理成简报，列出每项决定、负责人和下一步。",
    attachment: { name: "会议记录.txt", content: "新品发布周会\n决定将试用活动安排在周五。赵宁周三前给出报名页，林欣周四前校对文案，陈晨负责收集前三天的反馈。大家下周一复盘。" },
  },
  {
    id: "sales",
    title: "分析销售数据",
    description: "从 CSV 得到简报与看板",
    prompt: "按销售区域汇总附件里的实收金额，写一份简报，再做一个可按地区筛选的营收看板网页。",
    attachment: { name: "sales.csv", content: "销售区域,实收金额\n华东,7800\n华东,6800\n华南,5000\n华南,1800\n华北,2100\n华北,1300\n" },
  },
  {
    id: "app",
    title: "做一个小应用",
    description: "生成可交互的网页",
    prompt: "做一个周末出行清单网页，可以添加、勾选、删除物品，显示准备进度。",
  },
] as const;
