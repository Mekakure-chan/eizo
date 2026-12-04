"""Read the synthetic test MP4 using the same native demuxer as MPC-HC."""
import ctypes as c
import os
from fractions import Fraction
from pathlib import Path
import sys


class Packet(c.Structure):
    # Public AVPacket prefix in libavcodec 62.
    _fields_ = [('buf', c.c_void_p), ('pts', c.c_int64), ('dts', c.c_int64),
                ('data', c.c_void_p), ('size', c.c_int), ('stream', c.c_int), ('flags', c.c_int)]


def api(library, name, result, *arguments):
    fn = getattr(library, name)
    fn.argtypes, fn.restype = arguments, result
    return fn


def main(folder, movie, time_bases):
    with os.add_dll_directory(str(folder)):
        fmt = c.CDLL(str(folder / 'avformat-lav-62.dll'))
        codec = c.CDLL(str(folder / 'avcodec-lav-62.dll'))
        context = c.c_void_p
        packet = c.POINTER(Packet)
        open_file = api(fmt, 'avformat_open_input', c.c_int, c.POINTER(context), c.c_char_p, context, context)
        stream_info = api(fmt, 'avformat_find_stream_info', c.c_int, context, context)
        seek = api(fmt, 'av_seek_frame', c.c_int, context, c.c_int, c.c_int64, c.c_int)
        read = api(fmt, 'av_read_frame', c.c_int, context, packet)
        close = api(fmt, 'avformat_close_input', None, c.POINTER(context))
        allocate = api(codec, 'av_packet_alloc', packet)
        unref = api(codec, 'av_packet_unref', None, packet)
        free = api(codec, 'av_packet_free', None, c.POINTER(packet))
        # Open from cold and alternate backward and forward jumps on each handle.
        for positions in ((3600, 600, 3554), (1800, 3700, 30)):
            ctx = context()
            assert open_file(c.byref(ctx), str(movie).encode('utf-8'), None, None) >= 0
            pkt = allocate()
            try:
                assert pkt and stream_info(ctx, None) >= 0
                for seconds in positions:
                    assert seek(ctx, 0, int(seconds / time_bases[0]), 1) >= 0
                    first = {}
                    for _ in range(800):
                        assert read(ctx, pkt) >= 0
                        p = pkt.contents
                        if p.stream not in first:
                            first[p.stream] = p.pts * time_bases[p.stream]
                            if p.stream == 0:
                                assert p.flags & 1, (seconds, 'video preroll did not start at a keyframe')
                        unref(pkt)
                        if len(first) == 2:
                            break
                    assert first.keys() == {0, 1}, (seconds, first)
                    assert all(abs(pts - seconds) < 9.3 for pts in first.values()), (seconds, first)
            finally:
                free(c.byref(pkt))
                close(c.byref(ctx))
        print('LAV Filters: 6 forward and backward seeks passed')


if __name__ == '__main__':
    main(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), [Fraction(value) for value in sys.argv[3:5]])
