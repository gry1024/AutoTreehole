#!/usr/bin/env python3
"""由 treehole-daily.timer 触发的独立元数据回刷。"""

from contextlib import closing

import crawler


def main():
    try:
        with closing(crawler.db_connect()) as conn:
            crawler.daily_refresh(conn)
    except (crawler.CrawlError, crawler.sqlite3.Error) as exc:
        print(f"[daily] 回刷暂停：{exc}", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
