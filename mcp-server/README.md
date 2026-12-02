# AutoTreehole MCP

从树洞存档获取帖子、评论和周报。支持 Streamable HTTP 和 stdio。查询只读取站点数据库。

## 配置

支持 Streamable HTTP 的客户端可直接连接站点 MCP 页面提供的 `/mcp` 地址。使用本地 stdio 包时，将 `AUTOTREEHOLE_URL` 设置为站点根地址。服务开放只读查询，旧配置中的 `AUTOTREEHOLE_TOKEN` 可省略。

```json
{
  "mcpServers": {
    "autothole": {
      "command": "node",
      "args": ["<本地 mcp-server/index.js 的绝对路径>"],
      "env": { "AUTOTREEHOLE_URL": "<站点根地址>" }
    }
  }
}
```

首次从源码运行时，在 `mcp-server` 目录执行 `npm install`。本地包从站点读取工具目录。站点按 IP 对只读接口统一限流，每分钟 30 次。

## 可用工具

| 工具 | 用途 |
|---|---|
| `search_posts` | 按洞号、正文关键词、时间范围、最低收藏数筛选。用 `sort=time` 按最新发布排序，或用默认的 `sort=like` 按收藏排序 |
| `count_posts` | 用相同条件统计帖子数。省略条件时返回全库存档数 |
| `get_latest_posts` | 按发布时间降序列帖，支持筛选和分页 |
| `get_hot_posts` | 按收藏数降序列帖。默认最近 7 天，`days=0` 查询全部历史 |
| `get_post` | 按 `pid` 取全文和评论。`post.reply` 为上游回复数，`stored_comments` 为本地已收录评论数，`post.updated_at` 为最近一次观察的 Unix 秒数 |
| `get_weekly_reports` | 列出各期周报 |
| `get_weekly_report` | 按 `week_start` 时间戳取一期周报 |
| `get_digest` | 取新帖、热帖和周报摘要。`since` 可传天数（最多 365）或 Unix 秒数 |

列表和计数都可组合使用 `keyword`、`pid`、`min_like` 和 `days`。关键词匹配正文中的字面子串，单独传 `"#12345"` 可精确定位洞号。三个列表工具每页默认 15 条，最多 100 条。返回的 `total` 是所有匹配帖子数，`next_page` 是下一页页码，取值为 `null` 时已翻完。

### 调用示例

| 要查什么 | 工具和参数 |
|---|---|
| 考试相关帖子中，最近发布的第 2 页 | `search_posts({"keyword":"考试","sort":"time","page":2,"limit":100})` |
| 全部历史中收藏最多的 50 个帖子 | `get_hot_posts({"days":0,"limit":50})` |
| 最近 30 天提到选课且至少有 20 个收藏的帖子数 | `count_posts({"keyword":"选课","days":30,"min_like":20})` |
| 指定洞号的正文和前 50 条评论 | `get_post({"pid":12345,"comment_page":1,"comment_limit":50})` |

`get_post` 默认返回全部已收录评论。传入任一评论分页参数时，每页最多 100 条，按 `next_comment_page` 继续。

## 许可证

MIT
