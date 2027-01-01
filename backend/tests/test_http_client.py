import json as jsonlib

import httpx2
import pytest

from app.security import MASK, redact
from app.services import http
from app.services.http import ServiceError, json_get, json_request, tidy_url

KEY = "sekr3t-api-key-0123456789"


def use_transport(monkeypatch, handler):
    """Route every httpx2.Client the helper opens through handler; returns the seen requests and client kwargs."""
    seen: list[httpx2.Request] = []
    opened: list[dict] = []
    real = httpx2.Client

    def record(request):
        seen.append(request)
        return handler(request)

    def factory(**kw):
        opened.append(kw)
        return real(transport=httpx2.MockTransport(record), **kw)

    monkeypatch.setattr(http.httpx2, "Client", factory)
    return seen, opened


def ok_json(payload, status=200):
    return lambda request: httpx2.Response(status, json=payload)


def test_json_get_sends_headers_and_params(monkeypatch):
    seen, _ = use_transport(monkeypatch, ok_json({"ok": True}))
    result = json_get("https://radarr.example/api/v3/movie", headers={"X-Api-Key": KEY}, params={"a": 1, "b": "x y"})
    assert result == {"ok": True}
    [request] = seen
    assert request.method == "GET"
    assert request.headers["X-Api-Key"] == KEY
    assert request.url.host == "radarr.example"
    assert request.url.path == "/api/v3/movie"
    assert dict(request.url.params) == {"a": "1", "b": "x y"}


def test_params_merge_with_existing_query(monkeypatch):
    seen, _ = use_transport(monkeypatch, ok_json([]))
    json_get("https://t.example/api/v2?cmd=x", params={"apikey": KEY})
    params = dict(seen[0].url.params)
    assert params["apikey"] == KEY


def test_client_uses_timeout_and_no_auto_redirects(monkeypatch):
    _, opened = use_transport(monkeypatch, ok_json({}))
    json_get("https://a.example/")
    assert opened == [{"timeout": 45.0, "follow_redirects": False}]


def test_json_get_empty_body_is_none(monkeypatch):
    use_transport(monkeypatch, lambda request: httpx2.Response(200, content=b""))
    assert json_get("https://a.example/") is None


def test_json_get_non_json_body_raises(monkeypatch):
    # Unlike json_request, json_get has no text fallback.
    use_transport(monkeypatch, lambda request: httpx2.Response(200, text="<html>login</html>"))
    with pytest.raises(ValueError):
        json_get("https://a.example/")


@pytest.mark.parametrize("status", [400, 401, 404, 500, 503])
def test_json_get_error_status_raises_service_error(monkeypatch, status):
    use_transport(monkeypatch, lambda request: httpx2.Response(status, text="nope"))
    with pytest.raises(ServiceError) as caught:
        json_get("https://a.example/api")
    assert caught.value.status == status
    assert caught.value.service == "http"
    assert str(caught.value) == f"https://a.example/api returned {status}"


def test_json_get_unusual_2xx_is_not_an_error(monkeypatch):
    use_transport(monkeypatch, ok_json({"x": 1}, status=299))
    assert json_get("https://a.example/") == {"x": 1}


def test_error_message_leaves_out_params_and_headers(monkeypatch):
    use_transport(monkeypatch, lambda request: httpx2.Response(401, text="unauthorized"))
    with pytest.raises(ServiceError) as caught:
        json_get("https://t.example/api/v2", headers={"X-Api-Key": KEY}, params={"apikey": KEY})
    assert KEY not in str(caught.value)
    with pytest.raises(ServiceError) as caught:
        json_request("POST", "https://t.example/api", headers={"x-api-token": KEY}, params={"token": KEY}, json={})
    assert KEY not in str(caught.value)


def test_key_in_url_reaches_message_but_redact_masks_it(monkeypatch):
    # The helper itself does not redact; callers run the text through security.redact.
    use_transport(monkeypatch, lambda request: httpx2.Response(500, text=f"bad apikey={KEY}"))
    with pytest.raises(ServiceError) as caught:
        json_request("GET", f"https://t.example/api?apikey={KEY}")
    assert KEY in str(caught.value)
    cleaned = redact(caught.value)
    assert KEY not in cleaned
    assert MASK in cleaned


def test_json_request_sends_method_and_json_body(monkeypatch):
    seen, _ = use_transport(monkeypatch, ok_json({"id": 7}, status=201))
    result = json_request("POST", "https://s.example/api/v1/request", headers={"X-Api-Key": KEY}, params={"q": "1"}, json={"mediaId": 5})
    assert result == {"id": 7}
    [request] = seen
    assert request.method == "POST"
    assert jsonlib.loads(request.content) == {"mediaId": 5}
    assert request.headers["content-type"] == "application/json"
    assert request.url.params["q"] == "1"


def test_json_request_204_is_none(monkeypatch):
    use_transport(monkeypatch, lambda request: httpx2.Response(204))
    assert json_request("DELETE", "https://s.example/api/v1/media/3") is None


def test_json_request_empty_200_is_none(monkeypatch):
    use_transport(monkeypatch, lambda request: httpx2.Response(200, content=b""))
    assert json_request("PUT", "https://s.example/") is None


def test_json_request_non_json_falls_back_to_text(monkeypatch):
    use_transport(monkeypatch, lambda request: httpx2.Response(200, text="OK"))
    assert json_request("POST", "https://s.example/") == "OK"


def test_json_request_error_includes_capped_body_snippet(monkeypatch):
    body = "e" * 500
    use_transport(monkeypatch, lambda request: httpx2.Response(409, text=body))
    with pytest.raises(ServiceError) as caught:
        json_request("POST", "https://s.example/api")
    assert caught.value.status == 409
    assert str(caught.value) == f"https://s.example/api returned 409: {'e' * 240}"


def test_json_request_error_with_empty_body(monkeypatch):
    use_transport(monkeypatch, lambda request: httpx2.Response(500))
    with pytest.raises(ServiceError) as caught:
        json_request("GET", "https://s.example/api")
    assert str(caught.value) == "https://s.example/api returned 500: "


def test_same_host_redirect_is_followed_and_drops_params(monkeypatch):
    def handler(request):
        if request.url.path == "/api":
            return httpx2.Response(301, headers={"location": "/api/?page=2"})
        return httpx2.Response(200, json={"final": True})

    seen, _ = use_transport(monkeypatch, handler)
    assert json_get("https://a.example/api", headers={"X-Api-Key": KEY}, params={"apikey": KEY}) == {"final": True}
    assert [str(r.url) for r in seen] == [f"https://a.example/api?apikey={KEY}", "https://a.example/api/?page=2"]
    assert seen[1].headers["X-Api-Key"] == KEY


def test_http_to_https_same_host_is_followed(monkeypatch):
    def handler(request):
        if request.url.scheme == "http":
            return httpx2.Response(308, headers={"location": "https://A.example/x"})
        return httpx2.Response(200, json=1)

    seen, _ = use_transport(monkeypatch, handler)
    assert json_get("http://a.example/x") == 1
    assert len(seen) == 2


def test_cross_host_redirect_is_not_followed(monkeypatch):
    # Following would hand the API key to another host.
    seen, _ = use_transport(monkeypatch, lambda request: httpx2.Response(302, headers={"location": "https://evil.example/steal"}))
    # Reading it as an empty success would look like "never watched", or a finished DELETE.
    for call in (lambda: json_get("https://a.example/api", headers={"X-Api-Key": KEY}),
                 lambda: json_request("DELETE", "https://a.example/api", headers={"X-Api-Key": KEY})):
        with pytest.raises(ServiceError) as caught:
            call()
        assert caught.value.status == 302
    assert [r.url.host for r in seen] == ["a.example", "a.example"]


def test_redirect_without_location_is_returned(monkeypatch):
    seen, _ = use_transport(monkeypatch, lambda request: httpx2.Response(302, text=""))
    with pytest.raises(ServiceError):
        json_request("GET", "https://a.example/")
    assert len(seen) == 1


def test_303_switches_to_get_without_body(monkeypatch):
    def handler(request):
        if request.url.path == "/submit":
            return httpx2.Response(303, headers={"location": "/result"})
        return httpx2.Response(200, json={"done": True})

    seen, _ = use_transport(monkeypatch, handler)
    assert json_request("POST", "https://a.example/submit", json={"x": 1}) == {"done": True}
    assert [r.method for r in seen] == ["POST", "GET"]
    assert seen[1].content == b""


def test_307_keeps_method_and_body(monkeypatch):
    def handler(request):
        if request.url.path == "/old":
            return httpx2.Response(307, headers={"location": "/new"})
        return httpx2.Response(200, json={"ok": 1})

    seen, _ = use_transport(monkeypatch, handler)
    json_request("POST", "https://a.example/old", json={"x": 1})
    assert [r.method for r in seen] == ["POST", "POST"]
    assert jsonlib.loads(seen[1].content) == {"x": 1}


def test_redirect_loop_stops_after_max_hops(monkeypatch):
    seen, _ = use_transport(monkeypatch, lambda request: httpx2.Response(302, headers={"location": "/loop"}))
    with pytest.raises(ServiceError):
        json_get("https://a.example/loop")
    assert len(seen) == http._MAX_REDIRECTS + 1


def test_transport_errors_propagate(monkeypatch):
    def boom(request):
        raise httpx2.ConnectTimeout("timed out")

    use_transport(monkeypatch, boom)
    with pytest.raises(httpx2.TimeoutException):
        json_get("https://a.example/")


@pytest.mark.parametrize(
    ("left", "right", "expected"),
    [
        ("http://a.example/x", "https://A.EXAMPLE/y", True),
        ("https://a.example:8443/", "https://a.example/", False),
        ("https://a.example/", "https://b.example/", False),
        ("/relative", "/relative", False),
    ],
)
def test_same_host(left, right, expected):
    assert http._same_host(left, right) is expected


@pytest.mark.parametrize(("raw", "expected"), [("https://a.example/", "https://a.example"), ("https://a.example//", "https://a.example"), ("", ""), (None, "")])
def test_tidy_url(raw, expected):
    assert tidy_url(raw) == expected
