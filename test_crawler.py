#!/usr/bin/env python3
"""手动运行 python test_crawler.py 检查上游连通性和当前凭证。"""

import sys
from contextlib import closing
from datetime import datetime

import crawler


def main():
    current = crawler.credentials(crawler.read_settings())
    try:
        crawler.check_credentials(current)
    except crawler.CrawlError as exc:
        print(f"凭证检查失败，{exc}")
        return 1
    expiry = crawler.token_expiry(current[0])
    if expiry is not None:
        print(f"凭证有效期至 {datetime.fromtimestamp(expiry, crawler.SHANGHAI):%Y-%m-%d %H:%M %Z}")

    try:
        with closing(crawler.db_connect()) as conn:
            data = crawler.api_get(conn, "pku_hole", {"page": 1, "limit": 1}, current)
            posts = crawler.valid_posts(data, 1)
    except (crawler.CrawlError, crawler.sqlite3.Error) as exc:
        print(f"自检暂停，{exc}")
        return 1
    if posts:
        post = posts[0]
        print(f"读取成功，洞号 {post['pid']}，收藏 {post['likenum']}，回复 {post['reply']}")
    else:
        print("上游接受了请求，本页为空")
    return 0


if __name__ == "__main__":
    sys.exit(main())
