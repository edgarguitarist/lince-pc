#!/usr/bin/env python
"""Descargador HTTP multihilo con impersonación de Chrome (curl_cffi).

Hay CDN que filtran por huella TLS y limitan la velocidad por conexión. Aquí se
piden varios rangos del archivo en paralelo, cada hilo con su propia sesión que
imita a Chrome.

Uso:
    python rangos.py --url URL --out RUTA [--conexiones 16] [--impersonate chrome]
                     [--header "Nombre: valor"]... [--cookies archivo_netscape.txt]

Salida por stdout (una línea cada ~0,5 s):
    RANGOS|<bajado>|<total o vacío>|<velocidad bytes/s>
    RANGOS_OK|<total>            al terminar bien
Los errores van a stderr; la última línea es "ERROR: <mensaje>" y el código de
salida es distinto de cero.
"""
import argparse
import collections
import http.cookiejar
import json
import os
import queue
import re
import sys
import threading
import time
import urllib.request

from curl_cffi import requests as cr

TROZO_MAX = 8 * 1024 * 1024
TROZO_MIN = 1024 * 1024
REINTENTOS = 5
ESPERAS = (1, 2, 4, 8, 8)  # segundos antes de cada reintento
BLOQUE = 64 * 1024
TIMEOUT = 30
VENTANA_VELOCIDAD = 3.0
PERIODO_PROGRESO = 0.5


class Fatal(Exception):
    """Error que no se arregla reintentando."""


class Reintentable(Exception):
    """Fallo transitorio: se reintenta."""


class Estado:
    def __init__(self):
        self.lock = threading.Lock()
        self.bajado = 0
        self.parar = threading.Event()
        self.error = None

    def sumar(self, n):
        with self.lock:
            self.bajado += n

    def restar(self, n):
        with self.lock:
            self.bajado -= n

    def fallar(self, mensaje):
        with self.lock:
            if self.error is None:
                self.error = mensaje
        self.parar.set()


def salida(linea):
    sys.stdout.write(linea + "\n")
    sys.stdout.flush()


def terminar(codigo):
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(codigo)


def fallo_fatal(mensaje):
    sys.stderr.write("ERROR: " + mensaje + "\n")
    terminar(1)


def parsear_cabeceras(lista):
    cab = {}
    for texto in lista or []:
        if ":" not in texto:
            raise Fatal("Cabecera mal formada (falta ':'): %s" % texto)
        nombre, valor = texto.split(":", 1)
        cab[nombre.strip()] = valor.strip()
    return cab


def cabecera_cookie(archivo, url):
    jar = http.cookiejar.MozillaCookieJar(archivo)
    try:
        jar.load(ignore_discard=True, ignore_expires=True)
    except (OSError, http.cookiejar.LoadError) as e:
        raise Fatal("No se pudo leer el archivo de cookies: %s" % e)
    for c in jar:
        if c.expires == 0:  # cookie de sesión (yt-dlp escribe 0): no caduca
            c.expires = None
    req = urllib.request.Request(url)
    jar.add_cookie_header(req)
    return req.get_header("Cookie")


def construir_cabeceras(args):
    cab = parsear_cabeceras(args.header)
    if args.cookies and not any(k.lower() == "cookie" for k in cab):
        valor = cabecera_cookie(args.cookies, args.url)
        if valor:
            cab["Cookie"] = valor
    return cab


def nueva_sesion(args):
    return cr.Session(impersonate=args.impersonate)


def pedir(sesion, args, cabeceras, rango=None):
    cab = dict(cabeceras)
    if rango is not None:
        cab["Range"] = rango
    try:
        return sesion.get(args.url, headers=cab, stream=True, timeout=TIMEOUT)
    except Exception as e:
        raise Reintentable("fallo de conexión: %s" % e)


def revisar_estado(resp, esperado_parcial):
    c = resp.status_code
    if c in (200, 206):
        return
    if c in (408, 429) or c >= 500:
        raise Reintentable("el servidor respondió %d" % c)
    raise Fatal("El servidor respondió %d" % c)


def sondear(args, cabeceras):
    """Devuelve el total si el servidor admite rangos; None si no."""
    sesion = nueva_sesion(args)
    ultimo = None
    for intento in range(REINTENTOS + 1):
        try:
            resp = pedir(sesion, args, cabeceras, "bytes=0-0")
            try:
                if resp.status_code == 416:
                    return None
                revisar_estado(resp, True)
                if resp.status_code == 206:
                    m = re.match(r"\s*bytes\s+\d+-\d+/(\d+)\s*$", resp.headers.get("content-range", ""))
                    if m:
                        return int(m.group(1))
                return None
            finally:
                resp.close()
        except Reintentable as e:
            ultimo = e
            if intento < REINTENTOS:
                time.sleep(ESPERAS[intento])
    raise Fatal("No se pudo sondear la URL: %s" % ultimo)


# --------------------------------------------------------------- control

class Control:
    def __init__(self, ruta, total, trozo):
        self.ruta = ruta
        self.total = total
        self.trozo = trozo
        self.hechos = set()
        self.lock = threading.Lock()

    def cargar(self):
        try:
            with open(self.ruta, "r", encoding="utf-8") as f:
                d = json.load(f)
        except (OSError, ValueError):
            return
        if d.get("total") == self.total and d.get("trozo") == self.trozo:
            self.hechos = set(int(i) for i in d.get("hechos", []))

    def _guardar(self):
        tmp = self.ruta + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"total": self.total, "trozo": self.trozo, "hechos": sorted(self.hechos)}, f)
        os.replace(tmp, self.ruta)

    def marcar(self, i):
        with self.lock:
            self.hechos.add(i)
            self._guardar()

    def borrar(self):
        for r in (self.ruta, self.ruta + ".tmp"):
            try:
                os.remove(r)
            except OSError:
                pass


# ------------------------------------------------------------ descargas

def bajar_trozo(sesion, args, cabeceras, estado, i, inicio, fin):
    """Descarga [inicio, fin] (inclusive) retomando lo ya escrito en cada reintento."""
    largo = fin - inicio + 1
    escrito = 0
    ultimo = None
    for intento in range(REINTENTOS + 1):
        if estado.parar.is_set():
            return
        resp = None
        try:
            resp = pedir(sesion, args, cabeceras, "bytes=%d-%d" % (inicio + escrito, fin))
            if resp.status_code == 200:
                raise Fatal("El servidor dejó de aceptar rangos (respondió 200 a una petición con Range)")
            revisar_estado(resp, True)
            with open(args.out, "r+b") as f:
                f.seek(inicio + escrito)
                for datos in resp.iter_content(chunk_size=BLOQUE):
                    if estado.parar.is_set():
                        return
                    if not datos:
                        continue
                    falta = largo - escrito
                    if len(datos) > falta:
                        datos = datos[:falta]
                    f.write(datos)
                    escrito += len(datos)
                    estado.sumar(len(datos))
                    if escrito >= largo:
                        break
            if escrito >= largo:
                return
            raise Reintentable("conexión cortada antes de tiempo")
        except Reintentable as e:
            ultimo = e
        except Fatal:
            raise
        except Exception as e:  # errores de red de libcurl a mitad del cuerpo
            ultimo = e
        finally:
            if resp is not None:
                try:
                    resp.close()
                except Exception:
                    pass
        if intento < REINTENTOS:
            if estado.parar.wait(ESPERAS[intento]):
                return
    raise Fatal("El trozo %d falló tras %d reintentos: %s" % (i, REINTENTOS, ultimo))


def hilo_rangos(args, cabeceras, estado, cola, control, total, trozo):
    try:
        sesion = nueva_sesion(args)
        while not estado.parar.is_set():
            try:
                i = cola.get_nowait()
            except queue.Empty:
                return
            inicio = i * trozo
            fin = min(total, inicio + trozo) - 1
            bajar_trozo(sesion, args, cabeceras, estado, i, inicio, fin)
            if estado.parar.is_set():
                return
            control.marcar(i)
    except Fatal as e:
        estado.fallar(str(e))
    except Exception as e:
        estado.fallar("Fallo inesperado: %s" % e)


def hilo_unico(args, cabeceras, estado, resultado):
    """Una sola conexión en streaming (servidor sin rangos)."""
    try:
        sesion = nueva_sesion(args)
        ultimo = None
        for intento in range(REINTENTOS + 1):
            if estado.parar.is_set():
                return
            resp = None
            propio = 0
            try:
                resp = pedir(sesion, args, cabeceras)
                revisar_estado(resp, False)
                cl = resp.headers.get("content-length")
                total = int(cl) if cl and cl.isdigit() and not resp.headers.get("content-encoding") else None
                resultado["total"] = total
                with open(args.out, "wb") as f:
                    for datos in resp.iter_content(chunk_size=BLOQUE):
                        if estado.parar.is_set():
                            return
                        if datos:
                            f.write(datos)
                            propio += len(datos)
                            estado.sumar(len(datos))
                if total is not None and propio != total:
                    raise Reintentable("conexión cortada antes de tiempo")
                resultado["escrito"] = propio
                return
            except Reintentable as e:
                ultimo = e
            except Fatal:
                raise
            except Exception as e:
                ultimo = e
            finally:
                if resp is not None:
                    try:
                        resp.close()
                    except Exception:
                        pass
            estado.restar(propio)  # sin rangos no se puede retomar: se empieza de cero
            if intento < REINTENTOS:
                if estado.parar.wait(ESPERAS[intento]):
                    return
        raise Fatal("La descarga falló tras %d reintentos: %s" % (REINTENTOS, ultimo))
    except Fatal as e:
        estado.fallar(str(e))
    except Exception as e:
        estado.fallar("Fallo inesperado: %s" % e)


def vigilar(estado, hilos, total):
    """Imprime el progreso hasta que todos los hilos acaben o haya un error."""
    muestras = collections.deque()
    t0 = time.monotonic()
    while True:
        vivos = any(h.is_alive() for h in hilos)
        ahora = time.monotonic()
        with estado.lock:
            bajado = estado.bajado
        muestras.append((ahora, bajado))
        while len(muestras) > 1 and ahora - muestras[0][0] > VENTANA_VELOCIDAD:
            muestras.popleft()
        dt = muestras[-1][0] - muestras[0][0]
        vel = int((muestras[-1][1] - muestras[0][1]) / dt) if dt > 0 else 0
        salida("RANGOS|%d|%s|%d" % (bajado, "" if total is None else total, max(vel, 0)))
        if not vivos or estado.parar.is_set():
            return
        estado.parar.wait(PERIODO_PROGRESO)


def ejecutar(args):
    cabeceras = construir_cabeceras(args)
    total = sondear(args, cabeceras)
    estado = Estado()
    carpeta = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(carpeta, exist_ok=True)

    if total is not None and total > 0:
        conexiones = max(1, args.conexiones)
        trozo = min(TROZO_MAX, max(TROZO_MIN, -(-total // conexiones)))
        n = -(-total // trozo)
        control = Control(args.out + ".rangos.json", total, trozo)
        control.cargar()
        existe = os.path.exists(args.out) and os.path.getsize(args.out) == total
        if not existe:
            control.hechos = set()
        control.hechos = {i for i in control.hechos if 0 <= i < n}
        if existe:
            f = open(args.out, "r+b")
        else:
            f = open(args.out, "wb")
            f.truncate(total)
        f.close()
        estado.bajado = sum(min(total, (i + 1) * trozo) - i * trozo for i in control.hechos)
        pendientes = [i for i in range(n) if i not in control.hechos]
        cola = queue.Queue()
        for i in pendientes:
            cola.put(i)
        hilos = [
            threading.Thread(target=hilo_rangos, args=(args, cabeceras, estado, cola, control, total, trozo), daemon=True)
            for _ in range(max(1, min(conexiones, len(pendientes))))
        ] if pendientes else []
        for h in hilos:
            h.start()
        vigilar(estado, hilos, total)
        if estado.error:
            raise Fatal(estado.error)
        if len(control.hechos) != n:
            raise Fatal("La descarga quedó incompleta")
        if os.path.getsize(args.out) != total:
            raise Fatal("El tamaño final no coincide con el esperado")
        control.borrar()
        return total

    resultado = {}
    h = threading.Thread(target=hilo_unico, args=(args, cabeceras, estado, resultado), daemon=True)
    h.start()
    vigilar(estado, [h], None)
    if estado.error:
        raise Fatal(estado.error)
    esperado = resultado.get("total")
    final = os.path.getsize(args.out)
    if esperado is not None and final != esperado:
        raise Fatal("El tamaño final no coincide con el esperado")
    return final


def main():
    ap = argparse.ArgumentParser(description="Descarga multihilo con impersonación de Chrome")
    ap.add_argument("--url", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--conexiones", type=int, default=16)
    ap.add_argument("--impersonate", default="chrome")
    ap.add_argument("--header", action="append", default=[])
    ap.add_argument("--cookies")
    args = ap.parse_args()
    try:
        total = ejecutar(args)
    except Fatal as e:
        fallo_fatal(str(e))
    except KeyboardInterrupt:
        sys.stderr.write("ERROR: Interrumpido\n")
        terminar(130)
    except Exception as e:
        fallo_fatal("Fallo inesperado: %s" % e)
    salida("RANGOS_OK|%d" % total)
    terminar(0)


if __name__ == "__main__":
    main()
