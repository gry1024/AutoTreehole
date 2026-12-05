import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, patch

import crawler

wall_time, real_sleep = time.time, time.sleep


def post(pid, likes=0, reply=0, **fields):
    return dict({"pid": pid, "text": str(pid), "timestamp": 1_700_000_000,
                 "likenum": likes, "reply": reply}, **fields)


def comment(cid, pid):
    return {"cid": cid, "pid": pid, "text": str(cid), "timestamp": 1_700_000_000}


class CrawlerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.patch(crawler, "DB_PATH", str(Path(temp.name) / "treehole.db"))
        self.now = 1_700_000_100
        self.patch(crawler.time, "time", lambda: self.now)
        self.patch(crawler.time, "sleep", self.advance)
        self.auth = ("fixture", "fixture")
        self.db = crawler.db_connect()
        self.addCleanup(self.db.close)

    def patch(self, obj, key, value):
        change = patch.object(obj, key, value)
        change.start()
        self.addCleanup(change.stop)
        return value

    def advance(self, seconds):
        self.now += seconds

    def test_legacy_hot_posts_seeded_once_and_revisited_by_value(self):
        self.db.close()
        with closing(sqlite3.connect(crawler.DB_PATH)) as legacy, legacy:
            legacy.execute("DROP TABLE holes")
            legacy.execute("""CREATE TABLE holes (pid INTEGER PRIMARY KEY, text, type, timestamp, reply,
                likenum, extra, anonymous, tag, image_size, raw, crawled_at, deleted DEFAULT 0, category)""")
            for pid, likes, deleted in [(1, 19, 0), (2, 20, 0), (3, 50, 0), (4, 99, 1)]:
                legacy.execute("""INSERT INTO holes(pid,likenum,timestamp,crawled_at,category,deleted)
                    VALUES (?,?,100,101,'local',?)""", (pid, likes, deleted))
        with closing(crawler.db_connect()) as db:
            due = db.execute("SELECT pid FROM holes WHERE revisit_at<=? ORDER BY pid", (self.now,)).fetchall()
            self.assertEqual(due, [(2,), (3,)])
            request = self.patch(crawler, "_do_request", Mock(return_value=post(3, 70, 1, timestamp=100, text="edited")))
            self.assertTrue(crawler.refresh_due_post(db, self.auth))
            request.assert_called_once_with("pku/3", {}, self.auth)
            row = db.execute("SELECT text,likenum,reply,crawled_at,category,revisit_at FROM holes WHERE pid=3").fetchone()
            self.assertEqual(row, ("edited", 70, 1, 101, "local", self.now + 3 * crawler.DAY))
        with closing(crawler.db_connect()) as db:
            self.assertEqual(db.execute("SELECT revisit_at FROM holes WHERE pid=3").fetchone()[0], row[-1])
            request.return_value = post(2, 10)
            crawler.refresh_due_post(db, self.auth)
            self.assertIsNone(db.execute("SELECT revisit_at FROM holes WHERE pid=2").fetchone()[0])
        self.assertEqual(crawler.revisit_time(50, self.now, self.now), self.now + 6 * 3600)
        self.assertEqual(crawler.revisit_time(20, self.now, self.now), self.now + crawler.DAY)

    def test_discover_reuses_overlap_and_keeps_watermark_on_incomplete_pages(self):
        with self.db:
            crawler.sync_post(self.db, post(10, 1))
        first = {"data": [post(1, is_top=1), post(13), post(12)], "last_page": 3}
        second = {"data": [post(11), post(10, 5, 2, text="edited")]}
        request = self.patch(crawler, "_do_request", Mock(side_effect=[first, {"data": [], "last_page": 3}]))
        with self.assertRaises(crawler.CrawlError):
            crawler.discover(self.db, self.auth, Mock())
        self.assertEqual(crawler.db_max_pid(self.db), 10)
        request.side_effect = [first, second]
        self.assertEqual(crawler.discover(self.db, self.auth, Mock()), 13)
        self.assertEqual(self.db.execute("SELECT text,likenum,reply FROM holes WHERE pid=10").fetchone(),
                         ("edited", 5, 2))

    def test_migration_only_resumes_complete_matching_comment_archives(self):
        with self.db:
            self.db.execute("DROP TABLE crawler_comment_sync")
            self.db.execute("""CREATE TABLE crawler_comment_sync(pid INTEGER PRIMARY KEY, expected_reply INTEGER,
                            next_page INTEGER, retry_at INTEGER DEFAULT 0)""")
            self.db.executemany("INSERT INTO crawler_comment_sync(pid,expected_reply,next_page) VALUES (?,?,0)",
                                [(1, 18), (2, 18)])
            for cid in range(1, 19):
                crawler.save_comment(self.db, comment(cid, 1))
        with closing(crawler.db_connect()) as db:
            self.assertEqual(db.execute("SELECT last_synced_page FROM crawler_comment_sync ORDER BY pid").fetchall(),
                             [(2,), (0,)])

    def test_failed_detail_consumes_one_slot_without_changing_archived_post(self):
        with self.db:
            crawler.sync_post(self.db, post(7, 50))
            self.db.execute("UPDATE holes SET revisit_at=0 WHERE pid=7")
        request = self.patch(crawler, "_do_request", Mock(return_value=post(8, 55)))
        crawler.maintain(self.db, self.auth)
        self.assertEqual(self.db.execute("SELECT recent_page,try_revisit FROM crawler_refresh_progress").fetchone(),
                         (2, 0))
        self.assertEqual(request.call_count, 1)
        self.assertEqual(self.db.execute("SELECT pid,likenum,deleted,revisit_at FROM holes").fetchall(),
                         [(7, 50, 0, self.now + 3600)])
        request.return_value = {"data": [post(7, 50)]}
        with closing(crawler.db_connect()) as restarted:
            crawler.maintain(restarted, self.auth)
        self.assertEqual(self.db.execute("SELECT recent_page,try_revisit FROM crawler_refresh_progress").fetchone(),
                         (3, 1))
        self.assertEqual(request.call_args.args[:2], ("pku_hole", {"page": 2, "limit": crawler.PAGE_SIZE}))

    def test_buffered_discovery_cannot_overwrite_a_newer_daily_observation(self):
        with self.db:
            crawler.sync_post(self.db, post(7, 55, 8, text="current"), observed_at=self.now)
            crawler.sync_post(self.db, post(7, 1, 1, text="stale"), observed_at=self.now - 5)
        self.assertEqual(self.db.execute("SELECT text,likenum,reply FROM holes").fetchone(), ("current", 55, 8))
        self.assertEqual(self.db.execute("SELECT expected_reply FROM crawler_comment_sync").fetchone()[0], 8)

    def test_empty_or_malformed_feed_keeps_previous_counts(self):
        with self.db:
            crawler.sync_post(self.db, post(7, 55, 8))
        self.patch(crawler, "_do_request", Mock(side_effect=[
            {"data": [], "total": 0}, {"data": [post(8), post(7, likenum=None)]}]))
        for _ in range(2):
            with self.assertRaises(crawler.CrawlError):
                crawler.discover(self.db, self.auth, Mock())
        self.assertEqual(self.db.execute("SELECT pid,likenum,reply FROM holes").fetchall(), [(7, 55, 8)])

    def test_image_only_post_advances_discovery_and_queues_replies(self):
        with self.db:
            crawler.sync_post(self.db, post(10))
        photo = post(11, reply=2, type="image", text=None, image_size=[320, 200])
        self.patch(crawler, "_do_request", Mock(return_value={"data": [photo, post(10)]}))
        self.assertEqual(crawler.discover(self.db, self.auth, Mock()), 11)
        self.assertEqual(self.db.execute("SELECT text,reply FROM holes WHERE pid=11").fetchone(), (None, 2))
        self.assertEqual(self.db.execute("SELECT next_page FROM crawler_comment_sync WHERE pid=11").fetchone(), (1,))
        for bad in [dict(photo, type="text"), {k: v for k, v in photo.items() if k != "text"}]:
            with self.assertRaises(crawler.CrawlError):
                crawler.validate_post(bad)

    def test_migration_repairs_missing_and_partial_archives_only_once(self):
        with self.db:
            for pid in range(1, 6):
                crawler.sync_post(self.db, post(pid, reply=2))
            self.db.execute("UPDATE holes SET deleted=1 WHERE pid=5")
            self.db.execute("DROP TABLE crawler_comment_sync")
            self.db.execute("""CREATE TABLE crawler_comment_sync(pid INTEGER PRIMARY KEY, expected_reply INTEGER,
                            next_page INTEGER, retry_at INTEGER DEFAULT 0, last_synced_page INTEGER DEFAULT 0)""")
            self.db.executemany("INSERT INTO crawler_comment_sync VALUES (?,2,?,?,?)",
                                [(2, 0, 0, 1), (3, 2, self.now + 500, 1)])
            for cid, pid in [(20, 2), (40, 4), (41, 4)]:
                crawler.save_comment(self.db, comment(cid, pid))
        with closing(crawler.db_connect()) as upgraded, upgraded:
            jobs = upgraded.execute("SELECT pid,next_page,retry_at FROM crawler_comment_sync ORDER BY pid").fetchall()
            self.assertEqual(jobs, [(1, 1, self.now), (2, 1, self.now), (3, 2, self.now + 500)])
            upgraded.execute("UPDATE crawler_comment_sync SET next_page=0, visible_total=0 WHERE pid=1")
        with closing(crawler.db_connect()) as reopened:
            self.assertEqual(reopened.execute("SELECT next_page,visible_total FROM crawler_comment_sync WHERE pid=1")
                             .fetchone(), (0, 0))

    def test_opened_threads_precede_backlog_and_respect_upstream_visible_total(self):
        with self.db:
            for pid in (1, 2, 3):
                crawler.sync_post(self.db, post(pid, reply=3))
            self.db.execute("UPDATE crawler_comment_sync SET retry_at=0")
            self.db.execute("UPDATE crawler_comment_sync SET requested_at=? WHERE pid IN (1,2)", (self.now - 10,))
            self.db.execute("UPDATE crawler_comment_sync SET retry_at=? WHERE pid=1", (self.now + 600,))
        request = self.patch(crawler, "_do_request", Mock(return_value={"data": [], "last_page": 1, "total": 0}))
        self.assertTrue(crawler.sync_comment_page(self.db, self.auth, prefer_requested=True))
        self.assertEqual(request.call_args.args[0], "pku_comment_v3/2")
        with self.db:
            crawler.sync_post(self.db, post(2, reply=3), revisit=True)
        self.assertEqual(self.db.execute("""SELECT next_page,requested_at,visible_total,retry_at
                            FROM crawler_comment_sync WHERE pid=2""").fetchone(), (0, 0, 0, self.now + crawler.DAY))
        with self.db:
            crawler.sync_post(self.db, post(2, reply=4))
        self.assertEqual(self.db.execute("SELECT next_page,visible_total FROM crawler_comment_sync WHERE pid=2")
                         .fetchone(), (1, None))

    def test_comments_progress_even_when_discovery_fails_mid_catchup(self):
        with self.db:
            for pid in (1, 2):
                crawler.sync_post(self.db, post(pid, reply=1, timestamp=self.now - crawler.DAY))
        def fetch(path, params, credentials):
            if path.startswith("pku_comment_v3/"):
                pid = int(path.split("/")[1])
                return {"data": [comment(pid, pid)], "total": 1}
            self.assertEqual(params["limit"], 100)
            page = params["page"]
            return {"data": [post(12 - page, likenum=None if page == 5 else 0)]}
        self.patch(crawler, "_do_request", fetch)
        with self.assertRaises(crawler.CrawlError):
            crawler.discover(self.db, self.auth, Mock(), service_comments=True)
        self.assertEqual(self.db.execute("SELECT pid FROM comments ORDER BY pid").fetchall(), [(1,), (2,)])
        self.assertEqual(crawler.db_max_pid(self.db), 2)

    def test_fully_received_newer_comment_count_updates_the_post_and_checkpoint(self):
        with self.db:
            crawler.sync_post(self.db, post(7, reply=1))
        self.patch(crawler, "_do_request", Mock(return_value={
            "data": [comment(n, 7) for n in (1, 2, 3)], "last_page": 1, "total": 3}))
        crawler.sync_comment_page(self.db, self.auth)
        self.assertEqual(self.db.execute("SELECT reply FROM holes WHERE pid=7").fetchone(), (3,))
        self.assertEqual(self.db.execute("SELECT expected_reply,next_page FROM crawler_comment_sync WHERE pid=7")
                         .fetchone(), (3, 0))
        with self.db:
            crawler.sync_post(self.db, post(7, reply=2), observed_at=self.now + 5)
        crawler.sync_comment_page(self.db, self.auth)
        self.assertEqual(self.db.execute("SELECT reply FROM holes WHERE pid=7").fetchone(), (2,))

    def test_growing_thread_resumes_and_only_rereads_tail_after_completion(self):
        with self.db:
            crawler.sync_post(self.db, post(7, 50, 149))
            for cid in range(1, 136):
                crawler.save_comment(self.db, comment(cid, 7))
            self.db.execute("UPDATE crawler_comment_sync SET next_page=10, last_synced_page=9")
            crawler.sync_post(self.db, post(7, 50, 150))
        pages = []

        def fetch(path, params, credentials):
            page = params["page"]
            pages.append(page)
            total = 150 if len(pages) == 1 else 151
            rows = [comment(cid, 7) for cid in range((page - 1) * 15 + 1, min(total, page * 15) + 1)]
            rows[-1]["text"] = "updated"
            return {"data": rows, "current_page": page, "last_page": (total + 14) // 15, "total": total}
        self.patch(crawler, "_do_request", fetch)
        crawler.sync_comment_page(self.db, self.auth)
        with self.db:
            crawler.sync_post(self.db, post(7, 50, 151))
        while crawler.sync_comment_page(self.db, self.auth):
            pass
        self.assertEqual(pages, [10, 10, 11])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM comments").fetchone()[0], 151)
        with self.db:
            crawler.sync_post(self.db, post(7, 50, 151), revisit=True)
        self.assertEqual(self.db.execute("SELECT next_page FROM crawler_comment_sync").fetchone()[0], 11)

    def test_incomplete_reply_set_is_requeued_and_hot_job_has_a_slot(self):
        with self.db:
            crawler.sync_post(self.db, post(100, 1, 1))
            crawler.sync_post(self.db, post(2, 55, 3))
        request = self.patch(crawler, "_do_request", Mock(return_value={
            "data": [comment(1, 2)], "last_page": 1, "total": 3}))
        self.assertTrue(crawler.sync_comment_page(self.db, self.auth, prefer_followed=True))
        self.assertEqual(request.call_args.args[0], "pku_comment_v3/2")
        self.assertEqual(self.db.execute("SELECT next_page,retry_at FROM crawler_comment_sync WHERE pid=2").fetchone(),
                         (1, self.now + 3600))
        request.return_value = {"data": [comment(2, 100)], "last_page": 1, "total": 1}
        self.assertTrue(crawler.sync_comment_page(self.db, self.auth))
        self.assertEqual(request.call_args.args[0], "pku_comment_v3/100")

    def test_sliding_limit_shared_by_process_connections(self):
        starts = []
        self.patch(crawler, "_do_request", lambda path, params, credentials: starts.append((self.now, path)))
        with closing(crawler.db_connect()) as daily:
            for background in [True, True, True, True, False, False, False] * 2:
                path = "daily" if background else "main"
                crawler.api_get(daily if background else self.db, path, {}, self.auth, background=background)
        self.assertTrue(all(b[0] - a[0] >= crawler.REFRESH_SLEEP for a, b in zip(starts, starts[1:])))
        for at, _ in starts:
            window = [path for start, path in starts if at <= start < at + 60]
            self.assertLessEqual(len(window), 5)
            self.assertLessEqual(window.count("daily"), 3)

    def test_two_simultaneous_jobs_serialize_their_network_calls(self):
        self.patch(crawler.time, "time", wall_time)
        self.patch(crawler.time, "sleep", real_sleep)
        self.patch(crawler, "REFRESH_SLEEP", 0.01)
        order = []
        barrier = threading.Barrier(2, timeout=5)

        def fetch(path, params, credentials):
            order.append("start")
            real_sleep(0.05)
            order.append("end")

        def run(background):
            with closing(crawler.db_connect()) as conn:
                barrier.wait()
                crawler.api_get(conn, "pku_hole", {}, self.auth, background=background)

        self.patch(crawler, "_do_request", fetch)
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(run, [True, False]))
        self.assertEqual(order, ["start", "end", "start", "end"])

    def test_comment_denial_suspends_comment_queue_without_retrying_other_pids(self):
        with self.db:
            crawler.sync_post(self.db, post(1, reply=1))
            crawler.sync_post(self.db, post(2, reply=3))
        response = Mock(status_code=200, headers={})
        response.json.return_value = {"success": False, "code": 40001}
        send = self.patch(crawler._session, "get", Mock(return_value=response))
        self.assertFalse(crawler.sync_comment_page(self.db, self.auth))
        with closing(crawler.db_connect()) as restarted:
            self.assertFalse(crawler.sync_comment_page(restarted, self.auth))
            self.assertEqual(send.call_count, 1)
            self.assertEqual(restarted.execute("SELECT retry_at FROM crawler_comment_sync WHERE pid=2").fetchone()[0],
                             self.now + 7 * crawler.DAY)
            response.json.return_value = {"success": True, "data": {"data": [post(3), post(2, reply=3)]}}
            self.assertEqual(crawler.discover(restarted, self.auth, Mock()), 3)

    def test_retry_after_and_verification_survive_restart_and_block_both_jobs(self):
        response = Mock(status_code=429, headers={"Retry-After": "120"})
        send = self.patch(crawler._session, "get", Mock(return_value=response))
        for expected in ("rate_limited", "verification"):
            with self.assertRaises(crawler.CrawlError) as error:
                crawler.api_get(self.db, "pku_hole", {}, self.auth)
            self.assertEqual(error.exception.status, expected)
            attempts = send.call_count
            self.advance(60)
            with closing(crawler.db_connect()) as daily, self.assertRaises(crawler.CrawlError) as blocked:
                crawler.api_get(daily, "pku/7", {}, self.auth)
            self.assertEqual(blocked.exception.status, expected)
            self.assertGreaterEqual(blocked.exception.retry_after, 60)
            self.assertEqual(send.call_count, attempts)
            self.advance(blocked.exception.retry_after)
            response.status_code, response.headers = 200, {}
            response.json.return_value = {"success": False, "code": 40008}

    def test_backlog_shares_the_same_slots_between_new_recent_and_archived_threads(self):
        with self.db:
            for pid in range(1, 131):
                crawler.sync_post(self.db, post(pid, reply=1, timestamp=self.now - 3600 + pid))
            for pid in (200, 201):
                crawler.sync_post(self.db, post(pid, reply=1, likes=55, timestamp=self.now - 10 * crawler.DAY))
            self.db.execute("UPDATE crawler_comment_sync SET retry_at=0 WHERE pid>=200")
            self.db.execute("UPDATE holes SET deleted=1 WHERE pid=201")
        attempts = []
        def fetch(path, params, credentials):
            attempts.append(path)
            if path == "pku_hole":
                return {"data": [post(130, reply=1)]}
            pid = int(path.split("/")[1])
            return {"total": 1, "data": [comment(pid, pid)]}
        self.patch(crawler, "_do_request", fetch)
        for _ in range(12):
            start = len(attempts)
            crawler.discover(self.db, self.auth, Mock(), service_comments=True)
            crawler.maintain(self.db, self.auth)
            self.assertLessEqual(len(attempts) - start, 5)
        self.assertEqual(attempts.count("pku_hole"), 15)
        self.assertIn("pku_comment_v3/1", attempts)
        self.assertIn("pku_comment_v3/130", attempts)
        self.assertIn("pku_comment_v3/200", attempts)
        self.assertNotIn("pku_comment_v3/201", attempts)
        self.assertEqual(self.db.execute("SELECT count(*) FROM comments").fetchone()[0], 45)

    def test_archived_gap_waits_for_fresh_feed_evidence_in_recovery(self):
        stale = self.now - 6 * 3600
        with self.db:
            for pid in (8, 9):
                crawler.sync_post(self.db, post(pid, reply=1, timestamp=stale), observed_at=stale)
        request = self.patch(crawler, "_do_request", Mock())
        self.assertFalse(crawler.sync_comment_page(self.db, self.auth, recent_days=1))
        self.assertFalse(crawler.sync_comment_page(self.db, self.auth, prefer_requested=True))
        request.assert_not_called()
        request.side_effect = [{"data": [post(9, reply=1, timestamp=stale)]},
                               {"data": [comment(9, 9)], "total": 1}]
        crawler.refresh_page(self.db, self.auth, 51)
        self.assertTrue(crawler.sync_comment_page(self.db, self.auth, recent_days=1))
        self.assertEqual(self.db.execute("SELECT pid FROM comments").fetchall(), [(9,)])

    def test_rejection_diagnostics_only_emit_fixed_terms(self):
        self.assertEqual(crawler.refusal_detail({"data":{"message":"帖子不存在 private-detail"}}), "不存在")
        self.assertEqual(crawler.refusal_detail({"error":"private-detail"}), "未提供可识别原因")

    def test_coverage_counts_empty_partial_and_complete_positive_threads(self):
        with self.db:
            for pid in range(1, 7):
                crawler.sync_post(self.db, post(pid, reply=2))
            self.db.execute("UPDATE holes SET deleted=1 WHERE pid=4")
            self.db.execute("UPDATE holes SET reply=0 WHERE pid=5")
            self.db.execute("UPDATE holes SET timestamp=? WHERE pid=6", (self.now - crawler.DAY - 1,))
            for cid, pid in ((1, 2), (2, 3), (3, 3)):
                crawler.save_comment(self.db, comment(cid, pid))
        self.assertEqual(crawler.recent_comment_coverage(self.db, self.now),
                         dict(measured_at=self.now, posts_with_replies=3, empty=1, partial=1, complete=1))

    def test_detail_access_denial_rests_the_endpoint_and_the_post_across_restarts(self):
        with self.db:
            for pid in (1, 2):
                crawler.sync_post(self.db, post(pid, likes=55))
            self.db.execute("UPDATE holes SET revisit_at=0")
        request = self.patch(crawler, "_do_request", Mock(side_effect=crawler.CrawlError("auth", "denied")))
        with self.assertRaises(crawler.CrawlError):
            crawler.refresh_due_post(self.db, self.auth)
        with closing(crawler.db_connect()) as db:
            self.assertEqual(db.execute("SELECT detail_resume FROM crawler_refresh_progress").fetchone()[0],
                             self.now + crawler.DAY)
            self.assertEqual(db.execute("SELECT max(revisit_at) FROM holes").fetchone()[0], self.now + 7*crawler.DAY)
            self.advance(901)
            self.assertFalse(crawler.refresh_due_post(db, self.auth))
            self.assertEqual(request.call_count, 1)

    def test_daily_refresh_resumes_failed_page(self):
        self.patch(crawler, "DAILY_REFRESH_TARGET", 75)
        self.patch(crawler, "read_settings", lambda: {"PKU_TOKEN": "fixture", "PKU_UUID": "fixture"})
        self.patch(crawler, "read_health", lambda: {"status": "ok", "heartbeat": int(self.now)})
        request = self.patch(crawler, "_do_request", Mock(side_effect=[
            {"data": [post(2)]}, crawler.CrawlError("upstream", "temporary")]))
        with self.assertRaises(crawler.CrawlError):
            crawler.daily_refresh(self.db)
        request.side_effect = [{"data": [post(1)]}, {"data": []}]
        crawler.daily_refresh(self.db)
        self.assertEqual([call.args[1]["page"] for call in request.call_args_list], [1, 2, 2, 3])
        self.assertEqual(self.db.execute("SELECT daily_page FROM crawler_refresh_progress").fetchone(), (1,))
