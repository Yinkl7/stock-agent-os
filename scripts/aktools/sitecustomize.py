"""Runtime defaults for the local AKTools process.

Eastmoney currently resets requests without a browser user agent. AKShare's
shared HTTP helper is the narrowest place to add it for every AKTools endpoint.
"""

import os
from contextvars import ContextVar
from functools import wraps

import akshare as ak
import pandas as pd
from akshare.exceptions import RateLimitError
from akshare.stock.research import stock_notice
from akshare.utils import http
from akshare.utils.context import config

_proxy = os.environ.get("AKTOOLS_PROXY", "").strip()
config.set_proxies({"http": _proxy, "https": _proxy} if _proxy else {})

_original_session_init = __import__("requests").sessions.Session.__init__


def _session_init(self, *args, **kwargs):
    _original_session_init(self, *args, **kwargs)
    self.trust_env = False


__import__("requests").sessions.Session.__init__ = _session_init

_original_apply_defaults = http._apply_defaults


def _apply_defaults(kwargs: dict) -> dict:
    result = _original_apply_defaults(kwargs)
    headers = dict(result.get("headers") or {})
    headers.setdefault(
        "User-Agent",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    )
    result["headers"] = headers
    return result


http._apply_defaults = _apply_defaults


# AKShare 在零命中时仍访问空表的“代码”列。缺列的非空数据也会抛出同一
# KeyError，所以只在个股公告首次响应明确为空时提前结束，不能捕获 KeyError。
class _EmptyNotices(Exception):
    pass


_first_request = ContextVar("first_individual_notice_request", default=None)
_individual_notices = ak.stock_individual_notice_report


class _NoticeHttp:
    def get(self, url, **kwargs):
        response = http.get(url, **kwargs)
        first = _first_request.get()
        if first is None:
            return response
        if response.status_code == 429:
            raise RateLimitError("个股公告接口限流")
        response.raise_for_status()
        if first and response.status_code == 200:
            _first_request.set(False)
            data = response.json()["data"]
            hits = data["total_hits"]
            if type(hits) is int and hits == 0 and data["list"] == []:
                raise _EmptyNotices
        return response


@wraps(_individual_notices)
def _read_individual_notices(*args, **kwargs):
    token = _first_request.set(True)
    try:
        return _individual_notices(*args, **kwargs)
    except _EmptyNotices:
        return pd.DataFrame()
    finally:
        _first_request.reset(token)


# 只替换公告模块的引用，其他模块继续使用原有的共享 HTTP 工具。
stock_notice.http = _NoticeHttp()
ak.stock_individual_notice_report = _read_individual_notices
