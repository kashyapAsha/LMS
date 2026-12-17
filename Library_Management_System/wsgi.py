import os
import socket

# Ensure production mode (disable Werkzeug debug console) before importing app/Config
os.environ.setdefault('DEBUG', 'False')

from waitress import serve
from app import app
from config import Config


def _get_lan_ips():
    """Return non-loopback IPv4 addresses bound to this host."""
    ips = []
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith('127.') and not ip.startswith('169.254.') and ip not in ips:
                ips.append(ip)
    except OSError:
        pass
    return ips


if __name__ == '__main__':
    port = Config.PORT
    lan_ips = _get_lan_ips()
    print("=" * 64, flush=True)
    print(" Starting Library Management System (Production Waitress WSGI)", flush=True)
    print(f" Local URL    : http://127.0.0.1:{port}", flush=True)
    for ip in lan_ips:
        print(f" Intranet URL : http://{ip}:{port}", flush=True)
    print(f" Hostname URL : http://{socket.gethostname()}:{port}", flush=True)
    print("=" * 64, flush=True)
    serve(app, host='0.0.0.0', port=port, threads=8)
