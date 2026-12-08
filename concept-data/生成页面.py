#!/usr/bin/env python3
"""扫描当前目录所有 *.json（每股一个文件），合并生成 data.js 供 index.html 使用。
JSON 数据更新后重新运行即可刷新页面数据：python3 生成页面.py
"""
import glob
import json
import os
import re

DIR = os.path.dirname(os.path.abspath(__file__))


def load_stocks():
    stocks, bad = [], 0
    paths = sorted(glob.glob(os.path.join(DIR, "*.json")))
    paths += sorted(glob.glob(os.path.join(DIR, "st", "*.json")))
    for path in paths:
        try:
            with open(path, encoding="utf-8") as f:
                d = json.load(f)
        except Exception as e:
            bad += 1
            print(f"[跳过] {os.path.basename(path)}: {e}")
            continue
        if isinstance(d, dict):
            stocks.append(d)
    return stocks, bad


def code_of(d):
    m = re.search(r"(\d{6})", str(d.get("股票", "")))
    return m.group(1) if m else "999999"


def main():
    stocks, bad = load_stocks()
    stocks.sort(key=code_of)
    out = os.path.join(DIR, "data.js")
    with open(out, "w", encoding="utf-8") as f:
        f.write("window.STOCKS=")
        json.dump(stocks, f, ensure_ascii=False, separators=(",", ":"))
        f.write(";")
    size = os.path.getsize(out) / 1048576
    print(f"完成：{len(stocks)} 只股票 -> data.js（{size:.1f} MB），跳过 {bad} 个异常文件")


if __name__ == "__main__":
    main()
