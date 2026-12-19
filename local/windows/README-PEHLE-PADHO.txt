AIC DASHBOARD - LAPTOP VERSION (internet ke bina, WiMAX pe chalta hai)
======================================================================

JAANE SE PEHLE (ghar / internet pe, ek baar)
 1. Pehli zip (AIC-Local-1of2.zip) ko Desktop pe "Extract All" karo. (Zip ke andar se mat chalana!)
    Isse "AIC-Local" folder banega.
 1b. Doosri zip (AIC-Local-2of2.zip) kholo, usme se  node.part2  file nikaalo aur
    AIC-Local\node  folder ke andar copy-paste kar do. (Bas ek file.)
 2. start.bat pe double-click karo. Black window khulegi. (Pehli baar wo node.part1 + node.part2
    ko apne aap jod dega.)
 3. Windows Firewall ka popup aaye to "Allow access" dabao, aur DONO tick rakho
    (Private aur Public). Ye bahut zaroori hai, warna phones laptop tak nahi pahunchenge.
 4. Window me "AIC DASHBOARD SERVER CHALU HAI" aur ek address dikhega, jaise:
        https://192.168.1.5:3443
 5. Test ke baad  reset-data.bat  chalake saara test data saaf kar do.

DESERT ME (har baar)
 1. Laptop ko WiMAX network se jodo. DATE AUR TIME sahi hai ya nahi, check karo.
 2. start.bat double-click karo.
 3. Black window me jo address dikhe (https://...:3443), wahi phones/tablets ke Chrome me kholo.
    NOTE: laptop ka address kabhi kabhi badal jaata hai. Har baar window me dekh ke hi kholo.
 4. Pehli baar phone pe "Your connection is not private" aayega.
    "Advanced" -> "Proceed to ... (unsafe)" dabao. Ye sirf apne laptop ke liye hai, safe hai.
    Ek baar karne ke baad dobara nahi poochega.
 5. Camera permission "Allow" karo. Camera na chale to QR ka JSON paste wala box bhi hai.
 6. Black window ko BAND MAT KARNA (minimize kar sakte ho). Band hui to server band.
    Band karna ho to window me Ctrl+C dabao, ya window ka X.
 7. Laptop me sleep mode band rakho (Settings > Power > Sleep: Never) aur charger lagake rakho.

NETWORK TOOT JAAYE TO
 - Phone pe scan "OFFLINE - saved on phone" ke saath save ho jaata hai.
 - Header me "N scan pending" dikhega. Network aate hi apne aap server pe chale jaate hain.
 - Phone ka browser / tab band mat karo jab tak pending zero na ho.

ACCESS CODE (optional)
 - Agar chahte ho ki sirf code wale log dashboard khol sakein, to is folder me
   access-code.txt naam ki file banao, usme sirf ek code likho (jaise 4829), save karo.
 - Phir start.bat chalao. Har phone pe ek baar code poochega.
 - Code nahi chahiye to file mat banao.

DATA AUR BACKUP
 - Saara data: data\aic.db  (is folder ko pen drive me copy kar sakte ho)
 - Apne aap backup har 10 min: data\backup\
 - Poori scan history Excel me: phone/laptop ke browser me kholo
        https://<address>:3443/api/export.csv
   (access code lagaya ho to aakhir me  ?code=XXXX  jod do)

DIKKAT AAYE TO
 - Phone page nahi khol raha: laptop aur phone SAME WiMAX network pe hain? Firewall popup me
   Allow kiya tha? Address window se dobara dekho.
 - Time galat dikh raha: laptop ki date/time theek karo, server dobara chalao.
