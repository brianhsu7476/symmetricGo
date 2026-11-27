```
make                                                                          
./symgo train -m model.bin -r 600            # 從 model.bin 繼續訓練（--fresh 從頭開始）
./symgo eval -m model.bin --vs heur          # 也可 --vs random 或 --vs 另一個.bin
./symgo analyze -m model.bin 棋譜.txt         # 棋譜直接貼網頁上的紀錄        
./symgo export -m model.bin -o model.json    # 匯出權重給網頁用
```
