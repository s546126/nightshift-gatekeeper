export function shippingCost(order) {
  let cost = 0;
  if (order.country === 'US') {
    if (order.weightKg > 20) {
      if (order.express) {
        cost = 60;
      } else if (order.member) {
        cost = 25;
      } else {
        cost = 35;
      }
    } else if (order.weightKg > 5) {
      if (order.express) {
        cost = 30;
      } else {
        cost = order.member ? 8 : 12;
      }
    } else {
      cost = order.express ? 15 : (order.member ? 0 : 5);
    }
  } else if (order.country === 'CA' || order.country === 'MX') {
    if (order.weightKg > 20) {
      cost = order.express ? 90 : 50;
    } else if (order.weightKg > 5) {
      cost = order.express && !order.member ? 45 : 22;
    } else {
      cost = order.express ? 20 : 10;
    }
  } else {
    for (const item of order.items || []) {
      if (item.fragile) {
        cost += 7;
      } else if (item.hazmat && order.express) {
        cost += 40;
      } else if (item.hazmat || item.oversize) {
        cost += 15;
      }
    }
    cost += order.express ? 80 : 40;
  }
  if (order.coupon === 'FREESHIP' && order.country === 'US' && !order.express) {
    cost = 0;
  }
  return Math.round(cost * 100) / 100;
}
